'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, protocol, Menu } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const db = require('./database');
const agent = require('./agent_runner');
const selfCheck = require('../scripts/self_check.js');

const APP_SCHEME = 'pa';
const APP_HOST = 'app';
const ROOT = path.resolve(__dirname, '..');
const PDFJS_DIR = path.join(ROOT, 'node_modules', 'pdfjs-dist');

// 允许通过 pa://app/ 加载的目录白名单
const STATIC_MOUNTS = [
  { prefix: '/src/', dir: path.join(ROOT, 'src') },
  { prefix: '/pdf/', dir: PDFJS_DIR },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.icc': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

let mainWindow = null;
let database = null;
let shuttingDown = false;
let dbStatus = { mode: 'uninitialized', file: '', error: '' };
let settingsFile = '';
let watchedFolders = [];
let watchTimer = null;
const analysisQueue = [];
let analysisRunning = false;
let queueSeq = 0;
const pendingJobs = new Map(); // jobId -> { paperId, promise }
const chatInFlight = new Set(); // paperId 集合，防止同一论文并发发送
const paperTextCache = new Map(); // paperId -> { key, text }
const MAX_PAPER_TEXT_CACHE = 8;
const MAX_CHAT_INPUT = 8000;

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function toUserMessage(error, fallback = '操作失败') {
  const message = error && error.message ? String(error.message) : '';
  return message || fallback;
}

// 子进程不继承 API Key 等敏感环境变量
function childEnv() {
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  return env;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isPdfFile(filePath) {
  return typeof filePath === 'string' && filePath.toLowerCase().endsWith('.pdf');
}

function ensureOnDisk(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function paperIdFromPath(filePath, stat) {
  return `p_${crypto.createHash('sha1').update(filePath + ':' + Math.round(stat.size) + ':' + Math.round(stat.mtimeMs)).digest('hex').slice(0, 16)}`;
}

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

function loadSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed;
  } catch {
    return {};
  }
}

function validateSettings(values) {
  const clean = {};
  const errors = [];
  if (values.apiKey !== undefined && values.apiKey !== null && values.apiKey !== '') {
    if (typeof values.apiKey !== 'string' || values.apiKey.trim().length < 8) errors.push('API Key 格式不正确');
    else clean.apiKey = values.apiKey.trim();
  }
  if (values.clearKey === true) clean.apiKey = '';
  if (values.model !== undefined && values.model !== '') {
    if (typeof values.model !== 'string' || values.model.length > 120) errors.push('模型名称不正确');
    else clean.model = values.model.trim();
  }
  if (values.baseUrl !== undefined && values.baseUrl !== '') {
    let url;
    try { url = new URL(String(values.baseUrl).trim()); } catch { url = null; }
    if (!url || !['http:', 'https:'].includes(url.protocol)) errors.push('API Base URL 必须是 http(s) 地址');
    else clean.baseUrl = String(values.baseUrl).trim().replace(/\/+$/, '');
  }
  if (values.translationProvider !== undefined && values.translationProvider !== '') {
    if (!['api', 'argos'].includes(values.translationProvider)) errors.push('翻译方式无效');
    else clean.translationProvider = values.translationProvider;
  }
  return { clean, errors };
}

function saveSettings(values) {
  const { clean, errors } = validateSettings(values || {});
  if (errors.length) return { ok: false, error: errors.join('；') };
  const merged = { ...loadSettings(), ...clean };
  for (const [key, value] of Object.entries(merged)) {
    if (value === '' && key === 'apiKey') delete merged[key];
  }
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const temp = `${settingsFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(merged, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, settingsFile);
    applySettings();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `保存设置失败：${toUserMessage(error)}` };
  }
}

function applySettings() {
  const cfg = loadSettings();
  for (const key of ['OPENAI_API_KEY', 'OPENAI_MODEL', 'OPENAI_BASE_URL']) delete process.env[key];
  if (cfg.apiKey) process.env.OPENAI_API_KEY = cfg.apiKey;
  if (cfg.model) process.env.OPENAI_MODEL = cfg.model;
  if (cfg.baseUrl) process.env.OPENAI_BASE_URL = cfg.baseUrl;
}

function publicSettings() {
  const cfg = loadSettings();
  return {
    configured: Boolean(cfg.apiKey),
    model: cfg.model || 'gpt-4o-mini',
    baseUrl: cfg.baseUrl || 'https://api.openai.com/v1',
    translationProvider: cfg.translationProvider || (cfg.apiKey ? 'api' : 'argos'),
  };
}

/* ------------------------------------------------------------------ */
/* protocol                                                            */
/* ------------------------------------------------------------------ */

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async request => {
    try {
      const url = new URL(request.url);
      if (url.host !== APP_HOST) return new Response('Not found', { status: 404 });
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/' || pathname === '') pathname = '/src/index.html';
      for (const mount of STATIC_MOUNTS) {
        if (!pathname.startsWith(mount.prefix)) continue;
        const relative = pathname.slice(mount.prefix.length);
        const resolved = path.resolve(mount.dir, relative);
        if (resolved !== mount.dir && !resolved.startsWith(mount.dir + path.sep)) {
          return new Response('Forbidden', { status: 403 });
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          return new Response('Not found', { status: 404 });
        }
        const type = MIME[path.extname(resolved).toLowerCase()] || 'application/octet-stream';
        const data = await fs.promises.readFile(resolved);
        return new Response(data, { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' } });
      }
      return new Response('Not found', { status: 404 });
    } catch (error) {
      return new Response(`Error: ${toUserMessage(error)}`, { status: 500 });
    }
  });
}

/* ------------------------------------------------------------------ */
/* seeding                                                             */
/* ------------------------------------------------------------------ */

function expandHomePath(value) {
  const str = String(value || '');
  if (str === '~') return os.homedir();
  if (str.startsWith('~/')) return path.join(os.homedir(), str.slice(2));
  return str;
}

async function seedFromLegacyData() {
  if (database.getMeta('seeded') === '1') return;
  const projects = database.listProjects();
  const target = projects.find(p => p.name === '灵巧手与强化学习') || projects[0];
  if (!target) {
    database.setMeta('seeded', '1');
    return;
  }
  let legacy = [];
  // 本地私有种子优先，其次使用仓库内置的示例种子
  for (const name of ['papers.local.json', 'papers.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', name), 'utf8'));
      if (Array.isArray(parsed)) { legacy = parsed; break; }
    } catch { /* 尝试下一个文件 */ }
  }
  for (const item of legacy) {
    try {
      const expanded = expandHomePath(item && item.path);
      const filePath = expanded ? (path.isAbsolute(expanded) ? expanded : path.resolve(ROOT, expanded)) : '';
      if (!filePath || !isPdfFile(filePath)) continue;
      const stat = ensureOnDisk(filePath);
      if (!stat) continue;
      const sha = await sha256File(filePath);
      const existingBySha = database.findPaperBySha(sha);
      let paperId;
      if (existingBySha) {
        paperId = existingBySha.id;
      } else {
        paperId = item.id && !database.getPaperRow(item.id)
          ? item.id
          : paperIdFromPath(filePath, stat);
        if (database.getPaperRow(paperId)) paperId = paperIdFromPath(filePath, stat);
        database.insertPaper({
          id: paperId,
          filePath,
          filename: item.filename || path.basename(filePath),
          sha256: sha,
          size: stat.size,
          mtime: stat.mtimeMs,
          title: item.title || path.basename(filePath),
          titleZh: item.cnTitle && !/^待生成/.test(item.cnTitle) ? item.cnTitle : '',
          keywords: Array.isArray(item.keywords) ? item.keywords : [],
        });
        const fallback = item.analysis && typeof item.analysis === 'object' ? item.analysis : {};
        database.saveAnalysis({
          paperId,
          problem: fallback.problem && !/^待生成/.test(fallback.problem) ? fallback.problem : '',
          model: fallback.model && !/^待生成/.test(fallback.model) ? fallback.model : '',
          training: fallback.training && !/^待生成/.test(fallback.training) ? fallback.training : '',
          innovation: fallback.innovation && !/^待生成/.test(fallback.innovation) ? fallback.innovation : '',
          keywords: Array.isArray(item.keywords) ? item.keywords : [],
          evidence: [],
          limitations: [],
          status: 'pending',
        });
      }
      database.addPaperToProject(target.id, paperId);
    } catch (error) {
      console.error('[Paper Atlas] seed paper failed', item && item.path, error.message);
    }
  }
  database.setMeta('seeded', '1');
}

/* ------------------------------------------------------------------ */
/* paper import & analysis                                             */
/* ------------------------------------------------------------------ */

function enqueueAnalysis(paperId, options = {}) {
  const { force = false, useAgent = true } = options;
  if (pendingJobs.has(paperId)) return pendingJobs.get(paperId).jobId;
  const jobId = `job_${++queueSeq}`;
  const entry = { jobId, paperId, force, useAgent, resolve: null };
  const promise = new Promise(resolve => { entry.resolve = resolve; });
  pendingJobs.set(paperId, { jobId, promise, resolve: entry.resolve });
  analysisQueue.push(entry);
  emitAnalysisState(paperId, 'pending', '');
  runQueue();
  return jobId;
}

function emitAnalysisState(paperId, status, error = '') {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('analysis-state', { paperId, status, error });
}

async function runQueue() {
  if (analysisRunning) return;
  analysisRunning = true;
  while (analysisQueue.length) {
    if (shuttingDown || !database) break;
    const entry = analysisQueue.shift();
    const { paperId, force, useAgent } = entry;
    try {
      const row = database.getPaperRow(paperId);
      if (!row) continue;
      if (!force) {
        const current = database.getAnalysis(paperId);
        if (current && current.status === 'agent') continue;
      }
      const stat = ensureOnDisk(row.file_path);
      if (!stat) {
        database.saveAnalysis({
          paperId, problem: '', model: '', training: '', innovation: '', keywords: [],
          evidence: [], limitations: ['源文件已不存在，无法分析。'], status: 'error', error: '源文件已不存在',
        });
        emitAnalysisState(paperId, 'error', '源文件已不存在');
        continue;
      }
      emitAnalysisState(paperId, 'pending', '');
      applySettings();
      const hasKey = Boolean(process.env.OPENAI_API_KEY);
      let result;
      if (useAgent && hasKey) {
        result = await agent.analyze(row.file_path);
      } else {
        const extracted = await agent.extractText(row.file_path);
        result = extracted.text
          ? agent.heuristic(row.file_path, extracted.text)
          : {
              ...agent.heuristic(row.file_path, ''),
              status: 'error',
              error: extracted.error ? `无法提取 PDF 文本：${extracted.error}` : '未能从 PDF 中提取到文本（可能是扫描件）。',
            };
      }
      const save = {
        paperId,
        problem: result.problem || '',
        model: result.model || '',
        training: result.training || '',
        innovation: result.innovation || '',
        keywords: result.keywords || [],
        evidence: result.evidence || [],
        limitations: result.limitations || [],
        status: result.status || 'heuristic-draft',
        error: result.error || '',
      };
      database.saveAnalysis(save);
      if (result.title) database.updatePaperMeta(paperId, { title: String(result.title).slice(0, 260) });
      if (result.title_zh) database.updatePaperMeta(paperId, { titleZh: String(result.title_zh).slice(0, 260) });
      emitAnalysisState(paperId, save.status, save.error);
    } catch (error) {
      console.error('[Paper Atlas] analysis failed', paperId, error);
      try {
        const current = database.getAnalysis(paperId) || {};
        database.saveAnalysis({
          paperId,
          ...current,
          status: 'error',
          error: `分析失败：${toUserMessage(error)}`,
          limitations: Array.isArray(current.limitations) ? current.limitations : [],
        });
      } catch { /* ignore */ }
      emitAnalysisState(paperId, 'error', `分析失败：${toUserMessage(error)}`);
    } finally {
      const job = pendingJobs.get(paperId);
      if (job && job.jobId === entry.jobId) {
        pendingJobs.delete(paperId);
        try { job.resolve?.({ paperId }); } catch { /* ignore */ }
      }
    }
  }
  analysisRunning = false;
}

async function registerPdfFile(filePath, projectId, options = {}) {
  const stat = ensureOnDisk(filePath);
  if (!stat) throw new Error(`文件不存在：${path.basename(filePath)}`);
  if (!isPdfFile(filePath)) throw new Error(`不是 PDF 文件：${path.basename(filePath)}`);
  const project = database.getProject(projectId);
  if (!project) throw new Error('项目不存在');
  const sha = await sha256File(filePath);
  const existingBySha = database.findPaperBySha(sha);
  if (existingBySha) {
    database.addPaperToProject(projectId, existingBySha.id);
    return { paperId: existingBySha.id, duplicate: true, created: false };
  }
  let paperId = paperIdFromPath(filePath, stat);
  if (database.getPaperRow(paperId)) paperId = `p_${crypto.randomBytes(8).toString('hex')}`;
  database.insertPaper({
    id: paperId,
    filePath,
    filename: path.basename(filePath),
    sha256: sha,
    size: stat.size,
    mtime: stat.mtimeMs,
    title: path.basename(filePath, path.extname(filePath)),
    titleZh: '',
    keywords: [],
  });
  database.addPaperToProject(projectId, paperId);
  return { paperId, duplicate: false, created: true };
}

async function importPaths(filePaths, projectId, options = {}) {
  const results = { added: [], duplicates: [], failed: [], errors: [] };
  const seen = new Set();
  for (const filePath of filePaths) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    try {
      const { paperId, duplicate, created } = await registerPdfFile(filePath, projectId, options);
      if (duplicate) {
        results.duplicates.push({ path: filePath, filename: path.basename(filePath), paperId });
      } else if (created) {
        results.added.push({ paperId, path: filePath, filename: path.basename(filePath) });
        enqueueAnalysis(paperId, { useAgent: options.useAgent !== false });
      }
    } catch (error) {
      results.failed.push({ path: filePath, filename: path.basename(filePath) });
      results.errors.push(`${path.basename(filePath)}：${toUserMessage(error)}`);
    }
  }
  return results;
}

function listPdfFilesInFolder(folder) {
  const entries = fs.readdirSync(folder, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(folder, entry.name);
    if (entry.isFile() && isPdfFile(entry.name)) files.push(full);
    else if (entry.isDirectory()) {
      try { files.push(...listPdfFilesInFolder(full)); } catch { /* 权限不足的目录忽略 */ }
    }
  }
  return files;
}

function addWatchedFolder(folder) {
  const resolved = path.resolve(folder);
  if (!watchedFolders.includes(resolved)) watchedFolders.push(resolved);
  database.setMeta('watchedFolders', JSON.stringify(watchedFolders));
  startWatcher();
}

function removeWatchedFolder(folder) {
  watchedFolders = watchedFolders.filter(item => item !== folder);
  database.setMeta('watchedFolders', JSON.stringify(watchedFolders));
  startWatcher();
}

function startWatcher() {
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  if (!watchedFolders.length) return;
  const known = new Set(database.listAllPaperPaths());
  let scanning = false;
  watchTimer = setInterval(async () => {
    if (scanning) return;
    scanning = true;
    try {
      for (const folder of watchedFolders.slice()) {
        if (!fs.existsSync(folder)) continue;
        for (const file of listPdfFilesInFolder(folder)) {
          if (known.has(file)) continue;
          const projects = database.listProjects();
          const target = projects.find(p => p.name === path.basename(folder)) || projects[0];
          if (!target) continue;
          try {
            const { paperId, duplicate } = await registerPdfFile(file, target.id);
            known.add(file);
            if (!duplicate) enqueueAnalysis(paperId, { useAgent: true });
            mainWindow?.webContents.send('library-changed', { reason: 'watch', projectId: target.id });
          } catch (error) {
            // 失败（如文件正在拷贝）不加入 known，下轮自动重试
            console.error('[Paper Atlas] watcher import failed', file, error.message);
          }
        }
      }
    } catch (error) {
      console.error('[Paper Atlas] watcher error', error.message);
    } finally {
      scanning = false;
    }
  }, 5000);
  if (watchTimer.unref) watchTimer.unref();
}

/* ------------------------------------------------------------------ */
/* translation                                                         */
/* ------------------------------------------------------------------ */

function translateLocal(text) {
  return new Promise(resolve => {
    const script = path.join(ROOT, 'scripts', 'translate_local.py');
    const child = execFile(process.env.PYTHON || 'python3', [script], { timeout: 120000, maxBuffer: 4 * 1024 * 1024, env: childEnv() }, (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || stdout || error.message || '').trim();
        resolve({ ok: false, text: '未检测到可用的 Argos Translate 英译中语言包。请安装语言包，或在设置中配置 API。', detail: detail.slice(0, 400), original: text });
        return;
      }
      resolve({ ok: true, text: stdout.trim(), provider: 'argos', original: text });
    });
    child.on('error', error => resolve({ ok: false, text: '未检测到 Python 或 Argos Translate。', detail: error.message, original: text }));
    child.stdin.on('error', () => {});
    child.stdin.end(String(text || ''));
  });
}

async function translate(text) {
  const content = String(text || '').trim();
  if (!content) return { ok: false, text: '没有可翻译的内容。', original: '' };
  if (content.length > 8000) return { ok: false, text: '选中文本过长（最多 8000 字符），请分段翻译。', original: content };
  const cfg = loadSettings();
  applySettings();
  const provider = cfg.translationProvider || (cfg.apiKey ? 'api' : 'argos');
  if (provider === 'api') {
    if (!process.env.OPENAI_API_KEY) return { ok: false, text: '未配置 API Key，请在设置中填写 API Key，或切换为本地 Argos 翻译。', original: content };
    try {
      return { ok: true, text: await agent.translateWithApi(content), provider: 'api', original: content };
    } catch (error) {
      return { ok: false, text: 'API 翻译失败', detail: toUserMessage(error), original: content };
    }
  }
  return translateLocal(content);
}

/* ------------------------------------------------------------------ */
/* window                                                             */
/* ------------------------------------------------------------------ */

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 960,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: '#f6f7fb',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${APP_SCHEME}://${APP_HOST}/`)) event.preventDefault();
  });
  mainWindow.loadURL(`${APP_SCHEME}://${APP_HOST}/src/index.html`);
  if (process.env.PAPER_ATLAS_DEVTOOLS === '1') mainWindow.webContents.openDevTools({ mode: 'detach' });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: '文件',
      submenu: [
        { label: '导入文件夹…', accelerator: 'CmdOrCtrl+O', click: () => mainWindow?.webContents.send('menu-action', 'import-folder') },
        { label: '添加论文…', accelerator: 'CmdOrCtrl+Shift+O', click: () => mainWindow?.webContents.send('menu-action', 'import-files') },
        { type: 'separator' },
        isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' },
      ],
    },
    { label: '编辑', submenu: [{ role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' }, { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' }] },
    { label: '视图', submenu: [{ role: 'reload', label: '重新加载' }, { role: 'toggleDevTools', label: '开发者工具' }, { type: 'separator' }, { role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------------------------------------------ */
/* paper chat                                                          */
/* ------------------------------------------------------------------ */

async function getPaperTextForChat(paperId, filePath) {
  const stat = ensureOnDisk(filePath);
  if (!stat) return '';
  const key = `${stat.size}:${Math.round(stat.mtimeMs)}`;
  const cached = paperTextCache.get(paperId);
  if (cached && cached.key === key) {
    // LRU：命中后移到末尾
    paperTextCache.delete(paperId);
    paperTextCache.set(paperId, cached);
    return cached.text;
  }
  const extracted = await agent.extractText(filePath);
  const text = extracted.ok ? extracted.text : '';
  paperTextCache.set(paperId, { key, text });
  while (paperTextCache.size > MAX_PAPER_TEXT_CACHE) {
    paperTextCache.delete(paperTextCache.keys().next().value);
  }
  return text;
}

async function buildPaperContextForChat(paperId, row) {
  const analysis = database.getAnalysis(paperId) || {};
  const noteRow = database.getNote(paperId);
  const annotations = database.getAnnotations(paperId) || [];
  let paperText = '';
  try {
    paperText = await getPaperTextForChat(paperId, row.file_path);
  } catch (error) {
    console.warn('[Paper Atlas] chat: 提取论文文本失败', error);
  }
  return {
    title: row.title || row.filename,
    titleZh: row.title_zh || '',
    filename: row.filename,
    analysis,
    note: noteRow && noteRow.content ? noteRow.content : '',
    annotations,
    paperText,
  };
}

function requirePaperRow(paperId) {
  if (typeof paperId !== 'string' || !paperId) throw new Error('论文 ID 无效');
  const row = database.getPaperRow(paperId);
  if (!row) throw new Error('论文不存在');
  return row;
}

/* ------------------------------------------------------------------ */
/* ipc                                                                 */
/* ------------------------------------------------------------------ */

function registerIpc() {
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_event, ...args) => {
      try {
        return await fn(...args);
      } catch (error) {
        console.error(`[Paper Atlas] ipc ${channel} failed`, error);
        return { __error: toUserMessage(error) };
      }
    });
  };

  handle('db-status', () => dbStatus);
  handle('self-check', () => selfCheck.run());
  handle('get-settings', () => publicSettings());
  handle('save-settings', values => saveSettings(values));
  handle('test-api', async () => {
    applySettings();
    if (!process.env.OPENAI_API_KEY) return { ok: false, error: '未配置 API Key' };
    try {
      const r = await agent.testConnection();
      return { ok: true, reply: r.reply, model: process.env.OPENAI_MODEL, baseUrl: process.env.OPENAI_BASE_URL };
    } catch (error) {
      return { ok: false, error: toUserMessage(error), model: process.env.OPENAI_MODEL, baseUrl: process.env.OPENAI_BASE_URL };
    }
  });

  handle('projects:list', () => database.listProjects());
  handle('projects:create', name => database.createProject(name));
  handle('projects:rename', (id, name) => database.renameProject(id, name));
  handle('projects:delete', id => database.deleteProject(id));

  handle('papers:list', projectId => database.listPapers(projectId));
  handle('papers:remove', (projectId, paperId) => {
    database.removePaperFromProject(projectId, paperId);
    return { ok: true };
  });
  handle('papers:get', paperId => {
    const row = database.getPaperRow(paperId);
    if (!row) throw new Error('论文不存在');
    return {
      id: row.id,
      filename: row.filename,
      path: row.file_path,
      title: row.title || row.filename,
      titleZh: row.title_zh || '',
      keywords: (() => { try { const v = JSON.parse(row.keywords || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } })(),
      analysis: database.getAnalysis(paperId),
      progress: database.getProgress(paperId),
      note: database.getNote(paperId),
      annotations: database.getAnnotations(paperId),
    };
  });
  handle('papers:read-bytes', paperId => {
    const row = database.getPaperRow(paperId);
    if (!row) throw new Error('论文不存在');
    const stat = ensureOnDisk(row.file_path);
    if (!stat) {
      const missing = new Error('PDF 文件不存在或已被移动');
      missing.code = 'ENOENT';
      throw missing;
    }
    if (stat.size > 800 * 1024 * 1024) throw new Error('PDF 文件过大（超过 800MB），无法在阅读器中打开');
    return fs.promises.readFile(row.file_path);
  });
  handle('papers:open-external', paperId => {
    const row = database.getPaperRow(paperId);
    if (!row) throw new Error('论文不存在');
    if (!ensureOnDisk(row.file_path)) throw new Error('PDF 文件不存在或已被移动');
    return shell.openPath(row.file_path);
  });
  handle('papers:reveal', paperId => {
    const row = database.getPaperRow(paperId);
    if (!row) throw new Error('论文不存在');
    shell.showItemInFolder(row.file_path);
    return { ok: true };
  });
  handle('papers:touch', paperId => {
    database.touchPaperOpened(paperId);
    return { ok: true };
  });
  handle('papers:analyze', paperId => {
    const row = database.getPaperRow(paperId);
    if (!row) throw new Error('论文不存在');
    const force = true;
    const jobId = enqueueAnalysis(paperId, { force, useAgent: true });
    return { jobId };
  });

  handle('import:pick-folder', async projectId => {
    const result = await dialog.showOpenDialog(mainWindow, { title: '选择论文文件夹', properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const folder = result.filePaths[0];
    const files = listPdfFilesInFolder(folder);
    const imported = await importPaths(files, projectId, { useAgent: true });
    if (files.length > 0) addWatchedFolder(folder);
    return { canceled: false, folder, found: files.length, ...imported };
  });
  handle('import:pick-files', async projectId => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 PDF 论文',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PDF 文件', extensions: ['pdf'] }],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const imported = await importPaths(result.filePaths, projectId, { useAgent: true });
    return { canceled: false, found: result.filePaths.length, ...imported };
  });
  handle('import:paths', async (projectId, filePaths) => {
    const list = Array.isArray(filePaths) ? filePaths.filter(p => typeof p === 'string') : [];
    const pdfs = list.filter(isPdfFile);
    const imported = await importPaths(pdfs, projectId, { useAgent: true });
    return { canceled: false, found: pdfs.length, ...imported };
  });
  handle('watch:list', () => watchedFolders);
  handle('watch:remove', folder => { removeWatchedFolder(folder); return watchedFolders; });

  handle('annotations:list', paperId => database.getAnnotations(paperId));
  handle('annotations:save', annotation => database.saveAnnotation(annotation));
  handle('annotations:delete', id => {
    const num = Number(id);
    if (!Number.isInteger(num) || num < 1) throw new Error('标注 ID 无效');
    database.deleteAnnotation(num);
    return { ok: true };
  });

  handle('progress:get', paperId => database.getProgress(paperId));
  handle('progress:save', data => database.saveProgress(data.paperId, data.page, data.zoom));
  handle('notes:get', paperId => database.getNote(paperId));
  handle('notes:save', (paperId, content) => database.saveNote(paperId, content));

  handle('chat:history', paperId => {
    requirePaperRow(paperId);
    return database.listChatMessages(paperId);
  });
  handle('chat:send', async (paperId, content) => {
    const row = requirePaperRow(paperId);
    const question = typeof content === 'string' ? content.trim() : '';
    if (!question) return { ok: false, error: '消息内容不能为空', saved: false };
    if (question.length > MAX_CHAT_INPUT) {
      return { ok: false, error: `问题过长（最多 ${MAX_CHAT_INPUT} 字符）`, saved: false };
    }
    if (chatInFlight.has(paperId)) {
      return { ok: false, error: '上一条消息还在回答中，请稍候。', saved: false };
    }
    applySettings();
    if (!process.env.OPENAI_API_KEY) {
      return { ok: false, error: '未配置 API Key，请在设置中填写 API Key 后重试。', saved: false };
    }
    chatInFlight.add(paperId);
    try {
      const history = database.listChatMessages(paperId, 16);
      const userMessage = database.addChatMessage({ paperId, role: 'user', content: question });
      try {
        const context = await buildPaperContextForChat(paperId, row);
        const reply = await agent.chatWithPaper({ question, history, context });
        const assistantMessage = database.addChatMessage({ paperId, role: 'assistant', content: reply });
        return { ok: true, userMessage, assistantMessage };
      } catch (error) {
        return { ok: false, error: toUserMessage(error, '对话请求失败'), saved: true, userMessage };
      }
    } finally {
      chatInFlight.delete(paperId);
    }
  });
  handle('chat:clear', paperId => {
    requirePaperRow(paperId);
    if (chatInFlight.has(paperId)) {
      return { ok: false, error: '正在回答中，请稍后再清空。' };
    }
    const removed = database.clearChatMessages(paperId);
    return { ok: true, removed };
  });

  handle('translate', text => translate(text));

  handle('export:save', async (filename, content) => {
    if (typeof content !== 'string' || content.length > 5 * 1024 * 1024) throw new Error('导出内容无效');
    const safeName = String(filename || 'export.md').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出 Markdown',
      defaultPath: path.join(app.getPath('documents'), safeName),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    fs.writeFileSync(result.filePath, content, 'utf8');
    return { canceled: false, filePath: result.filePath };
  });
}

/* ------------------------------------------------------------------ */
/* lifecycle                                                           */
/* ------------------------------------------------------------------ */

protocol.registerSchemesAsPrivileged([{
  scheme: APP_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);

// 允许测试/隔离环境覆盖用户数据目录（必须在单实例锁之前设置）
if (process.env.PAPER_ATLAS_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.PAPER_ATLAS_USER_DATA));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    settingsFile = path.join(app.getPath('userData'), 'settings.json');
    applySettings();
    try {
      database = db.openDatabase(path.join(app.getPath('userData'), 'paper-atlas.sqlite'));
      dbStatus = database.status();
    } catch (error) {
      dbStatus = { mode: 'unavailable', file: '', error: toUserMessage(error) };
      console.error('[Paper Atlas] database unavailable', error);
      dialog.showErrorBox('Paper Atlas 无法打开数据库', toUserMessage(error));
      app.quit();
      return;
    }
    try {
      const stored = JSON.parse(database.getMeta('watchedFolders') || '[]');
      if (Array.isArray(stored)) watchedFolders = stored.filter(x => typeof x === 'string');
    } catch { watchedFolders = []; }
    registerAppProtocol();
    registerIpc();
    applySettings();
    await seedFromLegacyData();
    createWindow();
    buildMenu();
    startWatcher();
    // 启动时仅用本地规则生成草稿，避免在用户未主动触发时批量调用付费 API
    for (const paperId of database.listPendingAnalysisIds()) enqueueAnalysis(paperId, { useAgent: false });
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('before-quit', () => {
    shuttingDown = true;
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
    analysisQueue.length = 0;
    pendingJobs.clear();
    if (database) { try { database.close(); } catch { /* ignore */ } database = null; }
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

process.on('unhandledRejection', error => console.error('[Paper Atlas] unhandled rejection', error));
process.on('uncaughtException', error => console.error('[Paper Atlas] uncaught exception', error));
