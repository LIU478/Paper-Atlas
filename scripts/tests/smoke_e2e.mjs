// 端到端冒烟测试：启动真实 Electron（隔离 userData），通过 CDP 驱动渲染进程验证核心流程。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.PAPER_ATLAS_SMOKE_PORT || 9333);
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-smoke-'));
const FIXTURE = process.env.PAPER_ATLAS_SMOKE_PDF || path.join(os.tmpdir(), 'pa-smoke-fixture.pdf');
if (!fs.existsSync(FIXTURE)) {
  const src = path.join(ROOT, 'data', 'sample.pdf');
  if (!fs.existsSync(src)) {
    throw new Error('缺少冒烟测试 PDF：请设置 PAPER_ATLAS_SMOKE_PDF 或准备 data/sample.pdf');
  }
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  fs.copyFileSync(src, FIXTURE);
  // 追加注释标记，确保测试语料与种子示例的 SHA-256 不同
  fs.appendFileSync(FIXTURE, '\n% smoke fixture\n');
}

const results = [];
const consoleErrors = [];
let ws = null;
let msgId = 0;
const pending = new Map();

function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const mockState = { requests: [], reply: 'Mock 回答', delayMs: 0 };
let mockServer = null;

function startMockApi() {
  return new Promise(resolve => {
    mockServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        mockState.requests.push({ url: req.url, method: req.method, headers: req.headers, body: parsed });
        const reply = mockState.reply;
        const delay = mockState.delayMs;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
        }, delay);
      });
    });
    mockServer.listen(0, '127.0.0.1', () => resolve(mockServer.address().port));
  });
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error('evaluate failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  }
  return res.result?.value;
}

async function mouse(type, x, y, buttons = 0) {
  await send('Input.dispatchMouseEvent', {
    type, x, y,
    button: type === 'mouseMoved' ? 'none' : 'left',
    buttons,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  });
}

// 部分 Linux/高分屏环境下 CDP 鼠标坐标会按屏幕缩放或窗口偏移换算，
// 这里先用探针测量「发送坐标 → 页面 clientX/clientY」的仿射关系，再换算拖拽坐标。
async function probeMouse(rawX, rawY) {
  await evaluate(`(() => {
    window.__lastMouseProbe = null;
    if (!window.__mouseProbeHandler) {
      window.__mouseProbeHandler = event => { window.__lastMouseProbe = { x: event.clientX, y: event.clientY }; };
      window.addEventListener('mousemove', window.__mouseProbeHandler, true);
    }
    return true;
  })()`);
  await mouse('mouseMoved', rawX, rawY, 0);
  await sleep(40);
  return evaluate(`window.__lastMouseProbe`);
}

async function calibrateMouse() {
  const p1 = await probeMouse(50, 300);
  const p2 = await probeMouse(250, 300);
  const p3 = await probeMouse(50, 400);
  await evaluate(`(() => {
    if (window.__mouseProbeHandler) window.removeEventListener('mousemove', window.__mouseProbeHandler, true);
    window.__mouseProbeHandler = null;
    return true;
  })()`);
  if (!p1 || !p2 || !p3) return { sx: 1, ox: 0, sy: 1, oy: 0 };
  const sx = (p2.x - p1.x) / 200;
  const ox = p1.x - 50 * sx;
  const sy = (p3.y - p1.y) / 100;
  const oy = p1.y - 300 * sy;
  if (![sx, ox, sy, oy].every(Number.isFinite) || sx < 0.2 || sx > 5 || sy < 0.2 || sy > 5) {
    return { sx: 1, ox: 0, sy: 1, oy: 0 };
  }
  return { sx, ox, sy, oy };
}

async function dragDivider(deltaX) {
  const cal = await calibrateMouse();
  const rawX = x => (x - cal.ox) / cal.sx;
  const rawY = y => (y - cal.oy) / cal.sy;
  const geo = await evaluate(`(() => {
    const d = document.querySelector('#paneDivider').getBoundingClientRect();
    const a = document.querySelector('.analysis').getBoundingClientRect();
    return { x: d.x + d.width / 2, y: d.y + d.height / 2, width: a.width };
  })()`);
  await mouse('mouseMoved', rawX(geo.x), rawY(geo.y), 0);
  await mouse('mousePressed', rawX(geo.x), rawY(geo.y), 1);
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    await mouse('mouseMoved', rawX(geo.x + (deltaX * i) / steps), rawY(geo.y), 1);
    await sleep(8);
  }
  await mouse('mouseReleased', rawX(geo.x + deltaX), rawY(geo.y), 0);
  await sleep(200);
  return evaluate(`(() => ({
    width: document.querySelector('.analysis').getBoundingClientRect().width,
    dragging: document.querySelector('#paneDivider').classList.contains('dragging'),
    bodyClass: document.body.classList.contains('resizing-pane'),
    scrollOverflow: document.querySelector('.reader-body').scrollWidth - document.querySelector('.reader-body').clientWidth,
  }))()`);
}

// 真实桌面环境中系统鼠标事件可能偶发插入拖拽过程，导致宽度偏离；失败时复位并重试。
async function dragDividerChecked(deltaX) {
  const baseWidth = await evaluate(`document.querySelector('.analysis').getBoundingClientRect().width`);
  const expected = Math.max(280, Math.min(680, baseWidth - deltaX));
  let result = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    result = await dragDivider(deltaX);
    if (Math.abs(result.width - expected) <= 8 && !result.dragging && !result.bodyClass) return result;
    await evaluate(`(() => {
      document.querySelector('.reader-body').style.setProperty('--analysis-width', '${Math.round(baseWidth)}px');
      document.querySelector('#paneDivider').classList.remove('dragging');
      document.body.classList.remove('resizing-pane');
      return true;
    })()`);
    await sleep(150);
  }
  return result;
}

async function waitFor(fn, timeoutMs = 20000, interval = 150, label = 'condition') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) { last = error.message; }
    await sleep(interval);
  }
  throw new Error(`超时等待 ${label}：${JSON.stringify(last)}`);
}

const child = spawn(path.join(ROOT, 'node_modules/electron/dist/electron'), [
  `--remote-debugging-port=${PORT}`, ROOT,
], {
  env: {
    ...process.env,
    PAPER_ATLAS_USER_DATA: USER_DATA,
    ELECTRON_ENABLE_LOGGING: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stderr = '';
child.stderr.on('data', d => { stderr += d.toString(); });
child.stdout.on('data', d => { stderr += d.toString(); });

async function connect() {
  const start = Date.now();
  while (Date.now() - start < 30000) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find(t => t.type === 'page' && /^pa:\/\/app\//.test(t.url));
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve);
          ws.addEventListener('error', reject);
        });
        ws.addEventListener('message', ev => {
          const msg = JSON.parse(ev.data);
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message));
            else p.resolve(msg.result);
          } else if (msg.method === 'Runtime.exceptionThrown') {
            const d = msg.params.exceptionDetails;
            consoleErrors.push(`exception: ${d.exception?.description || d.text}`);
          } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
            consoleErrors.push('console.error: ' + msg.params.args.map(a => a.description || a.value).join(' '));
          }
        });
        await send('Runtime.enable');
        return;
      }
    } catch { /* retry */ }
    await sleep(300);
  }
  throw new Error('无法连接 Electron 调试端口：' + stderr.slice(-2000));
}

async function main() {
  await connect();
  await evaluate(`window.__paClicks = 0`);

  // 1. 初始加载 + 种子迁移
  const initial = await waitFor(() => evaluate(`(async () => {
    const s = window.__paperAtlas?.state;
    if (!s || !s.projects.length || !s.activeProjectId) return null;
    if (!s.papers.length && s.projects.some(p => p.name === '灵巧手与强化学习')) {
      await window.__paperAtlas.loadProjects();
      await window.__paperAtlas.loadPapers();
    }
    if (!s.activeProjectId) return null;
    return { projects: s.projects.map(p => ({ id: p.id, name: p.name, count: p.paperCount })), activeId: s.activeProjectId, papers: s.papers.length, banner: Boolean(document.querySelector('.health-banner')) };
  })()`), 30000, 300, '初始加载');
  record('应用加载并完成种子迁移', initial.projects.some(p => p.name === '灵巧手与强化学习'), JSON.stringify(initial.projects.map(p => p.name)));
  record('默认项目存在并载入论文', initial.papers >= 1, `当前项目论文数 ${initial.papers}`);
  record('无自检告警横幅', !initial.banner);

  // 2. 新建项目（UI 弹窗流程，验证 prompt() 已被替换）
  await evaluate(`document.querySelector('#addProject').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#confirmModal').classList.contains('hidden')`), 3000, 100, '新建项目弹窗');
  await evaluate(`(() => {
    const input = document.querySelector('#confirmInput');
    input.value = 'Smoke 测试项目';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#confirmOk').click();
  })()`);
  const created = await waitFor(() => evaluate(`window.__paperAtlas.state.projects.find(p => p.name === 'Smoke 测试项目') || null`), 5000, 150, '项目创建');
  record('新建项目（弹窗输入）', Boolean(created), created?.id || '');
  record('新建后自动切换为当前项目', await evaluate(`window.__paperAtlas.state.activeProjectId === ${JSON.stringify(created.id)}`));

  // 3. 重名校验
  await evaluate(`document.querySelector('#addProject').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#confirmModal').classList.contains('hidden')`), 3000, 100, '新建项目弹窗2');
  await evaluate(`(() => {
    const input = document.querySelector('#confirmInput');
    input.value = 'Smoke 测试项目';
    document.querySelector('#confirmOk').click();
  })()`);
  await waitFor(() => evaluate(`!document.querySelector('#confirmError').classList.contains('hidden')`), 3000, 100, '重名校验');
  const dupErr = await evaluate(`document.querySelector('#confirmError').textContent`);
  record('重名项目被拒绝', /已存在/.test(dupErr), dupErr);
  await evaluate(`document.querySelector('#confirmCancel').click()`);

  // 4. 重命名（通过 ⋯ 菜单）
  await evaluate(`document.querySelector('.project-menu[data-menu="${created.id}"]').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#projectMenu').classList.contains('hidden')`), 3000, 100, '项目菜单');
  await evaluate(`document.querySelector('#projectMenu [data-act="rename"]').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#confirmModal').classList.contains('hidden')`), 3000, 100, '重命名弹窗');
  await evaluate(`(() => {
    const input = document.querySelector('#confirmInput');
    input.value = 'Smoke 重命名项目';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#confirmOk').click();
  })()`);
  const renamed = await waitFor(() => evaluate(`window.__paperAtlas.state.projects.find(p => p.id === ${JSON.stringify(created.id)} && p.name === 'Smoke 重命名项目') || null`), 5000, 150, '项目重命名');
  record('项目重命名', Boolean(renamed));

  // 5. 导入论文 + 去重
  const imported = await evaluate(`window.paperAPI.importPaths(${JSON.stringify(created.id)}, [${JSON.stringify(FIXTURE)}])`);
  record('导入新论文', imported.added?.length === 1, JSON.stringify({ added: imported.added?.length, failed: imported.failed?.length, errors: imported.errors }));
  const again = await evaluate(`window.paperAPI.importPaths(${JSON.stringify(created.id)}, [${JSON.stringify(FIXTURE)}])`);
  record('重复导入被去重', again.duplicates?.length === 1 && again.added?.length === 0);
  const badImport = await evaluate(`window.paperAPI.importPaths(${JSON.stringify(created.id)}, ['/tmp/not-a-pdf.txt', '/tmp/does-not-exist.pdf'])`);
  record('非法/缺失文件导入被安全拒绝', badImport.failed?.length === 1 && badImport.added?.length === 0, JSON.stringify(badImport.errors));
  await evaluate(`(async () => { await window.__paperAtlas.loadProjects(); await window.__paperAtlas.loadPapers(); })()`);
  const paperId = imported.added[0].paperId;
  const listed = await waitFor(() => evaluate(`window.__paperAtlas.state.papers.find(p => p.id === ${JSON.stringify(paperId)}) || null`), 5000, 150, '论文出现在列表');
  record('导入论文出现在当前项目列表', Boolean(listed), listed?.title || '');
  record('论文卡片渲染', await evaluate(`Boolean(document.querySelector('.paper-card[data-id="${paperId}"]'))`));

  // 6. 分析队列（无 API Key 时走本地 heuristic）
  const analyzed = await waitFor(() => evaluate(`(async () => {
    const p = (await window.paperAPI.listPapers(${JSON.stringify(created.id)})).find(x => x.id === ${JSON.stringify(paperId)});
    return p && p.analysis && ['heuristic-draft', 'agent', 'error'].includes(p.analysis.status) ? p : null;
  })()`), 30000, 300, '论文分析完成');
  record('分析队列产出结果', analyzed.analysis.status === 'heuristic-draft', `status=${analyzed.analysis.status} title=${analyzed.title}`);

  // 7. 打开阅读器，验证 PDF 渲染与文本层
  await evaluate(`document.querySelector('.paper-card[data-id="${paperId}"]').click()`);
  const readerReady = await waitFor(() => evaluate(`(() => {
    const r = window.__paperAtlas.state.reader;
    if (!r.open || !r.pdfDoc) return null;
    const spans = document.querySelectorAll('#textLayer span').length;
    const canvas = document.querySelector('#pdfCanvas');
    if (!spans || !canvas.width) return null;
    return { numPages: r.pdfDoc.numPages, spans, canvasW: canvas.width, canvasH: canvas.height, pageNum: document.querySelector('#pageNum').textContent, msgHidden: document.querySelector('#pdfMessage').classList.contains('hidden') };
  })()`), 30000, 300, 'PDF 渲染');
  record('阅读器加载 PDF 并渲染画布', readerReady.canvasW > 0 && readerReady.spans > 0, `页数=${readerReady.numPages} 文本span=${readerReady.spans} 画布=${readerReady.canvasW}x${readerReady.canvasH}`);
  record('文本层与消息层状态正确', readerReady.msgHidden && new RegExp(`^1 / ${readerReady.numPages}$`).test(readerReady.pageNum), readerReady.pageNum);

  // 7.5 拖动分隔条调整分析栏宽度
  const initialAnalysisWidth = await evaluate(`document.querySelector('.analysis').getBoundingClientRect().width`);
  const drag1 = await dragDividerChecked(-100);
  record('拖动分隔条向左加宽分析栏', Math.abs(drag1.width - (initialAnalysisWidth + 100)) <= 8 && !drag1.dragging && !drag1.bodyClass, `width=${drag1.width} (初始 ${initialAnalysisWidth})`);
  record('拖动后阅读器无水平溢出', drag1.scrollOverflow <= 1, `overflow=${drag1.scrollOverflow}`);
  const drag2 = await dragDividerChecked(100);
  record('拖动分隔条向右收窄分析栏', Math.abs(drag2.width - (drag1.width - 100)) <= 8 && !drag2.dragging, `width=${drag2.width} (拖拽前 ${drag1.width})`);

  // 8. 翻页
  if (readerReady.numPages > 1) {
    await evaluate(`document.querySelector('#nextPage').click()`);
    const page2 = await waitFor(() => evaluate(`document.querySelector('#pageNum').textContent.startsWith('2 /') ? document.querySelector('#pageNum').textContent : null`), 15000, 200, '翻到第2页');
    record('翻页', true, page2);
    await evaluate(`document.querySelector('#prevPage').click()`);
    await waitFor(() => evaluate(`document.querySelector('#pageNum').textContent.startsWith('1 /')`), 15000, 200, '翻回第1页');
    record('返回第1页', true);
  }

  // 9. 选中文本 → 工具条 → 高亮
  const toolbarShown = await evaluate(`(async () => {
    const spans = [...document.querySelectorAll('#textLayer span')].filter(s => s.textContent.trim().length > 4);
    const span = spans[0];
    const range = document.createRange();
    range.selectNodeContents(span);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.querySelector('#pdfContainer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await new Promise(r => setTimeout(r, 150));
    return { tooltip: !document.querySelector('#selectionTooltip').classList.contains('hidden'), selected: window.__paperAtlas.state.reader.selection?.text || '' };
  })()`);
  record('选中文本弹出操作工具条', toolbarShown.tooltip && toolbarShown.selected.length > 0, toolbarShown.selected.slice(0, 40));
  await evaluate(`document.querySelector('#highlight').click()`);
  const savedAnn = await waitFor(() => evaluate(`(async () => {
    const list = await window.paperAPI.getAnnotations(${JSON.stringify(paperId)});
    return list.length ? list : null;
  })()`), 5000, 200, '高亮保存');
  record('高亮保存到数据库', savedAnn.length === 1 && savedAnn[0].type === 'highlight' && savedAnn[0].normalized === true && savedAnn[0].rects.length > 0, `rects=${savedAnn[0].rects.length}`);
  const markCount = await evaluate(`document.querySelectorAll('#annotationLayer .mark.highlight').length`);
  record('高亮绘制在页面上', markCount === savedAnn[0].rects.length, `marks=${markCount}`);

  // 10. 标注标签页 + 删除
  await evaluate(`document.querySelector('.analysis-tabs button[data-tab="annotations"]').click()`);
  const annTab = await evaluate(`document.querySelectorAll('#analysisContent .annotation-item').length`);
  record('标注列表展示', annTab === 1, `items=${annTab}`);
  await evaluate(`document.querySelector('#analysisContent [data-delete]').click()`);
  await waitFor(() => evaluate(`window.__paperAtlas.state.reader.annotations.length === 0`), 5000, 200, '删除标注');
  record('删除标注', await evaluate(`(async () => (await window.paperAPI.getAnnotations(${JSON.stringify(paperId)})).length)()`) === 0);

  // 11. 笔记保存
  await evaluate(`document.querySelector('.analysis-tabs button[data-tab="notes"]').click()`);
  await waitFor(() => evaluate(`Boolean(document.querySelector('#noteEditor'))`), 3000, 100, '笔记编辑器');
  await evaluate(`(() => {
    const ed = document.querySelector('#noteEditor');
    ed.value = 'smoke note 中文笔记';
    ed.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#noteSave').click();
  })()`);
  const note = await waitFor(() => evaluate(`(async () => { const n = await window.paperAPI.getNote(${JSON.stringify(paperId)}); return n.content === 'smoke note 中文笔记' ? n : null; })()`), 5000, 200, '笔记持久化');
  record('笔记保存并持久化', Boolean(note));

  // 12. 阅读进度持久化
  const progress = await evaluate(`window.paperAPI.getProgress(${JSON.stringify(paperId)})`);
  record('阅读进度已记录', progress.page >= 1 && progress.zoom > 0, JSON.stringify({ page: progress.page, zoom: progress.zoom }));

  // 13. 关键词标签页（分析结果）
  await evaluate(`document.querySelector('.analysis-tabs button[data-tab="summary"]').click()`);
  const summaryText = await evaluate(`document.querySelector('#analysisContent').textContent.slice(0, 200)`);
  record('分析面板展示结构化总结', summaryText.includes('主要解决问题'), summaryText.replace(/\s+/g, ' ').slice(0, 60));

  // 14. 翻译（无 API Key / 无 Argos 语言包时应优雅降级）
  const trans = await evaluate(`window.paperAPI.translate('Hello world')`);
  record('翻译在未配置时优雅降级', trans && typeof trans.text === 'string' && trans.ok === false, String(trans?.text || '').slice(0, 60));

  // 14.5 AI 对话：未配置 API Key 时提示错误并保留输入
  await evaluate(`document.querySelector('.analysis-tabs button[data-tab="chat"]').click()`);
  await waitFor(() => evaluate(`Boolean(document.querySelector('#chatInput'))`), 3000, 100, 'AI 对话面板');
  await waitFor(() => evaluate(`!document.querySelector('#chatMessages').textContent.includes('正在加载')`), 3000, 100, '对话历史加载');
  await evaluate(`(() => {
    const input = document.querySelector('#chatInput');
    input.value = '未配置时的问题';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  const noKeyChat = await waitFor(() => evaluate(`(() => {
    const err = document.querySelector('#chatError');
    if (!err || err.classList.contains('hidden')) return null;
    return { error: err.textContent, input: document.querySelector('#chatInput').value, messages: window.__paperAtlas.state.reader.chatMessages.length };
  })()`), 5000, 100, '未配置 Key 对话提示');
  const noKeySaved = await evaluate(`(async () => (await window.paperAPI.listChatMessages(${JSON.stringify(paperId)})).length)()`);
  record('AI 对话未配置 API Key 时提示并保留输入', /未配置 API Key/.test(noKeyChat.error) && noKeyChat.input === '未配置时的问题' && noKeyChat.messages === 0 && noKeySaved === 0, JSON.stringify({ ...noKeyChat, saved: noKeySaved }));

  // 14.6 AI 对话：Mock OpenAI 兼容接口验证上下文、多轮历史、持久化与清空
  const mockPort = await startMockApi();
  const settingsSaved = await evaluate(`window.paperAPI.saveSettings({ apiKey: 'sk-smoke-test-key', model: 'mock-model', baseUrl: 'http://127.0.0.1:${mockPort}/v1', translationProvider: 'api' })`);
  record('对话测试前保存 Mock API 设置', settingsSaved?.ok === true, JSON.stringify(settingsSaved));

  mockState.delayMs = 400;
  mockState.reply = 'Mock 回答：论文提出了一种新方法。';
  mockState.requests.length = 0;
  await evaluate(`(() => {
    const input = document.querySelector('#chatInput');
    input.value = '这篇论文的核心创新是什么？';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  const sendingState = await waitFor(() => evaluate(`(() => {
    const btn = document.querySelector('#chatSend');
    const list = document.querySelector('#chatMessages');
    if (!btn || !btn.disabled) return null;
    return { disabled: btn.disabled, inputDisabled: document.querySelector('#chatInput').disabled, pending: list.textContent.includes('正在思考') };
  })()`), 3000, 50, '发送中状态');
  record('发送中禁用输入并显示思考状态', sendingState.disabled && sendingState.inputDisabled && sendingState.pending, JSON.stringify(sendingState));
  const chatDone = await waitFor(() => evaluate(`(() => {
    const r = window.__paperAtlas.state.reader;
    if (r.chatSending || r.chatMessages.length < 2) return null;
    const bubbles = [...document.querySelectorAll('#chatMessages .chat-bubble')].map(el => el.textContent);
    return { messages: r.chatMessages.map(m => ({ role: m.role, content: m.content })), bubbles, error: document.querySelector('#chatError').classList.contains('hidden') ? '' : document.querySelector('#chatError').textContent };
  })()`), 8000, 100, 'AI 对话回答');
  const firstReq = mockState.requests[0] || {};
  const firstBody = firstReq.body || {};
  const systemMsg = firstBody.messages?.[0]?.content || '';
  const userMsg = firstBody.messages?.[firstBody.messages.length - 1]?.content || '';
  record('AI 对话返回并展示回答', chatDone.messages.length === 2 && chatDone.messages[1].role === 'assistant' && chatDone.messages[1].content === mockState.reply && chatDone.bubbles.includes(mockState.reply) && !chatDone.error, JSON.stringify(chatDone.messages.map(m => m.role)));
  record('对话请求携带模型、鉴权与论文上下文', firstReq.url === '/v1/chat/completions' && firstReq.headers?.authorization === 'Bearer sk-smoke-test-key' && firstBody.model === 'mock-model' && systemMsg.includes('【论文基本信息】') && systemMsg.includes('【已有结构化分析】') && systemMsg.includes('【用户阅读笔记】') && systemMsg.includes('smoke note 中文笔记') && systemMsg.includes('【论文全文') && userMsg === '这篇论文的核心创新是什么？', JSON.stringify({ url: firstReq.url, model: firstBody.model, systemLen: systemMsg.length, user: userMsg.slice(0, 30) }));

  mockState.delayMs = 0;
  mockState.reply = 'Mock 回答二：实验在仿真环境中完成。';
  const reqCountBefore = mockState.requests.length;
  await evaluate(`(() => {
    const input = document.querySelector('#chatInput');
    input.value = '实验设置是什么？';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#chatSend').click();
  })()`);
  const chatDone2 = await waitFor(() => evaluate(`window.__paperAtlas.state.reader.chatMessages.length >= 4 && !window.__paperAtlas.state.reader.chatSending ? window.__paperAtlas.state.reader.chatMessages.map(m => ({ role: m.role, content: m.content })) : null`), 8000, 100, '第二轮 AI 对话');
  const secondReq = mockState.requests[reqCountBefore] || {};
  const secondMsgs = secondReq.body?.messages || [];
  record('多轮对话携带历史消息', chatDone2.length === 4 && secondMsgs.length >= 4 && secondMsgs.some(m => m.role === 'user' && m.content === '这篇论文的核心创新是什么？') && secondMsgs.some(m => m.role === 'assistant' && m.content === 'Mock 回答：论文提出了一种新方法。') && secondMsgs[secondMsgs.length - 1]?.content === '实验设置是什么？', `messages=${secondMsgs.length}`);
  const persistedChat = await evaluate(`window.paperAPI.listChatMessages(${JSON.stringify(paperId)})`);
  record('对话记录持久化到数据库', Array.isArray(persistedChat) && persistedChat.length === 4 && persistedChat[0].role === 'user' && persistedChat[3].role === 'assistant' && persistedChat[3].content === 'Mock 回答二：实验在仿真环境中完成。', `count=${persistedChat?.length}`);

  await evaluate(`document.querySelector('#chatClear').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#confirmModal').classList.contains('hidden')`), 3000, 100, '清空确认');
  await evaluate(`document.querySelector('#confirmOk').click()`);
  await waitFor(() => evaluate(`window.__paperAtlas.state.reader.chatMessages.length === 0`), 5000, 100, '清空对话');
  const cleared = await evaluate(`(async () => (await window.paperAPI.listChatMessages(${JSON.stringify(paperId)})).length)()`);
  const chatEmptyShown = await evaluate(`document.querySelector('#chatMessages').textContent.includes('还没有对话')`);
  record('清空对话记录', cleared === 0 && chatEmptyShown, `remaining=${cleared}`);
  await evaluate(`window.paperAPI.saveSettings({ clearKey: true })`);

  // 15. 关闭阅读器
  await evaluate(`document.querySelector('#back').click()`);
  await waitFor(() => evaluate(`!window.__paperAtlas.state.reader.open`), 5000, 150, '关闭阅读器');
  record('关闭阅读器并返回项目', await evaluate(`document.querySelector('#paperGrid').children.length > 0`));

  // 16. 设置弹窗校验
  await evaluate(`document.querySelector('#settings').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#settingsModal').classList.contains('hidden')`), 3000, 100, '设置弹窗');
  await evaluate(`(() => {
    document.querySelector('#baseUrlInput').value = 'ftp://bad';
    document.querySelector('#settingsSave').click();
  })()`);
  const settingsErr = await waitFor(() => evaluate(`document.querySelector('#settingsError').classList.contains('hidden') ? null : document.querySelector('#settingsError').textContent`), 3000, 150, '设置校验');
  record('设置项非法 URL 被拒绝', /Base URL/.test(settingsErr), settingsErr);
  await evaluate(`document.querySelector('#settingsCancel').click()`);

  // 17. 删除项目（通过 ⋯ 菜单 + 确认）
  await evaluate(`document.querySelector('.project-menu[data-menu="${created.id}"]').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#projectMenu').classList.contains('hidden')`), 3000, 100, '项目菜单2');
  await evaluate(`document.querySelector('#projectMenu [data-act="delete"]').click()`);
  await waitFor(() => evaluate(`!document.querySelector('#confirmModal').classList.contains('hidden')`), 3000, 100, '删除确认');
  await evaluate(`document.querySelector('#confirmOk').click()`);
  await waitFor(() => evaluate(`!window.__paperAtlas.state.projects.some(p => p.id === ${JSON.stringify(created.id)})`), 5000, 200, '项目删除');
  record('删除项目', true);
  const remaining = await evaluate(`(async () => {
    const projects = await window.paperAPI.listProjects();
    const rows = await window.paperAPI.listPapers(projects.find(p => p.name === '灵巧手与强化学习').id);
    return { projects: projects.length, basePapers: rows.length };
  })()`);
  record('删除项目不影响其他项目', remaining.projects >= 3 && remaining.basePapers >= 1, JSON.stringify(remaining));

  // 18. 搜索与筛选
  await evaluate(`(() => {
    const search = document.querySelector('#search');
    search.value = 'zzzz-no-match-zzzz';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(300);
  const noMatch = await evaluate(`document.querySelector('#emptyState').classList.contains('hidden') ? 'hidden' : document.querySelector('#emptyState').textContent`);
  record('搜索无结果展示空状态', /没有匹配/.test(noMatch), String(noMatch).slice(0, 40));
  await evaluate(`(() => {
    const search = document.querySelector('#search');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(300);

  // 19. 控制台错误（过滤测试中预期无错误）
  record('渲染进程无未捕获异常/console.error', consoleErrors.length === 0, consoleErrors.slice(0, 5).join(' | '));

  const failed = results.filter(r => !r.ok);
  console.log(`\n=== 结果：${results.length - failed.length}/${results.length} 通过 ===`);
  if (failed.length) {
    console.log('失败项：');
    for (const f of failed) console.log(` - ${f.name}: ${f.detail}`);
  }
  return failed.length;
}

main().then(code => {
  try { ws?.close(); } catch {}
  try { mockServer?.close(); } catch {}
  try { child.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(USER_DATA, { recursive: true, force: true }); } catch {}
    process.exit(code ? 1 : 0);
  }, 800);
}).catch(async error => {
  console.error('SMOKE ERROR:', error.message);
  console.error('--- stderr tail ---\n' + stderr.slice(-3000));
  if (consoleErrors.length) console.error('consoleErrors:', consoleErrors.slice(0, 10));
  try { ws?.close(); } catch {}
  try { mockServer?.close(); } catch {}
  try { child.kill('SIGKILL'); } catch {}
  try { fs.rmSync(USER_DATA, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
