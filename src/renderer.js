import './pdf_compat.js';
import * as pdfjsLib from '../pdf/build/pdf.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./pdf_worker_entry.js', import.meta.url).href;

const PDF_ASSET_BASE = new URL('../pdf/', import.meta.url).href;
const PDF_OPTIONS = {
  cMapUrl: `${PDF_ASSET_BASE}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${PDF_ASSET_BASE}standard_fonts/`,
  wasmUrl: `${PDF_ASSET_BASE}wasm/`,
  iccUrl: `${PDF_ASSET_BASE}iccs/`,
};

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const api = window.paperAPI;

const state = {
  projects: [],
  activeProjectId: null,
  papers: [],
  filter: 'all',
  sort: 'recent',
  search: '',
  watchedFolders: [],
  reader: {
    open: false,
    paper: null,
    pdfDoc: null,
    page: 1,
    scale: 1.15,
    renderTask: null,
    renderToken: 0,
    loadingToken: 0,
    annotations: [],
    selection: null,
    tab: 'summary',
    noteDirty: false,
    chatMessages: [],
    chatLoaded: false,
    chatLoading: false,
    chatSending: false,
    chatError: '',
    chatDraft: '',
  },
};

const STATUS_LABEL = {
  pending: '待分析',
  agent: 'Agent 已生成',
  'heuristic-draft': '本地草稿',
  error: '分析失败',
};

const FILTER_LABEL = { all: '全部', recent: '最近阅读', annotated: '已标注' };

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function formatDate(value) {
  if (!value) return '';
  const normalized = /^\d{4}-\d{2}-\d{2} /.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

let toastTimer = null;
function toast(message, type = 'info') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), type === 'error' ? 5200 : 2800);
}

async function runSafely(fn, fallbackMessage = '操作失败') {
  try {
    return await fn();
  } catch (error) {
    console.error(error);
    toast(`${fallbackMessage}：${error?.message || error}`, 'error');
    return null;
  }
}

function debounce(fn, wait = 200) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

/* ------------------------------------------------------------------ */
/* 弹窗：确认 / 输入                                                   */
/* ------------------------------------------------------------------ */

function openConfirm({ title, message, confirmText = '确定', danger = false, input = null }) {
  return new Promise(resolve => {
    const modal = $('#confirmModal');
    $('#confirmTitle').textContent = title;
    $('#confirmMessage').textContent = message || '';
    $('#confirmMessage').classList.toggle('hidden', !message);
    const wrap = $('#confirmInputWrap');
    const inputEl = $('#confirmInput');
    const errorEl = $('#confirmError');
    errorEl.classList.add('hidden');
    wrap.classList.toggle('hidden', !input);
    if (input) {
      $('#confirmInputLabel').textContent = input.label || '名称';
      inputEl.value = input.value || '';
      inputEl.placeholder = input.placeholder || '';
    } else {
      inputEl.value = '';
    }
    const okButton = $('#confirmOk');
    const cancelButton = $('#confirmCancel');
    okButton.textContent = confirmText;
    okButton.className = danger ? 'danger' : 'primary';
    const close = result => {
      modal.classList.add('hidden');
      okButton.onclick = null;
      cancelButton.onclick = null;
      inputEl.onkeydown = null;
      modal.onclick = null;
      resolve(result);
    };
    const submit = async () => {
      if (!input) return close(true);
      const value = inputEl.value.trim();
      if (!value) {
        errorEl.textContent = `${input.label || '名称'}不能为空`;
        errorEl.classList.remove('hidden');
        inputEl.focus();
        return;
      }
      if (input.validate) {
        let message = null;
        try {
          message = await input.validate(value);
        } catch (error) {
          message = error?.message || '校验失败';
        }
        if (message) {
          errorEl.textContent = message;
          errorEl.classList.remove('hidden');
          inputEl.focus();
          return;
        }
      }
      close(value);
    };
    okButton.onclick = submit;
    cancelButton.onclick = () => close(null);
    inputEl.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } };
    modal.onclick = event => { if (event.target === modal) close(null); };
    modal.classList.remove('hidden');
    if (input) { inputEl.focus(); inputEl.select(); } else okButton.focus();
  });
}

/* ------------------------------------------------------------------ */
/* 项目与论文列表                                                      */
/* ------------------------------------------------------------------ */

async function loadProjects(selectId = null) {
  let projects;
  try {
    projects = await api.listProjects();
  } catch (error) {
    toast(`读取项目失败：${error?.message || error}`, 'error');
    return;
  }
  if (!Array.isArray(projects)) projects = [];
  state.projects = projects;
  if (selectId && projects.some(p => p.id === selectId)) state.activeProjectId = selectId;
  if (!state.activeProjectId || !projects.some(p => p.id === state.activeProjectId)) {
    state.activeProjectId = projects[0]?.id || null;
  }
  renderProjects();
}

function renderProjects() {
  const container = $('#projects');
  if (!state.projects.length) {
    container.innerHTML = '<div class="section-label">暂无项目</div>';
    return;
  }
  container.innerHTML = state.projects.map(project => {
    const active = project.id === state.activeProjectId;
    return `
      <div class="project ${active ? 'active' : ''}" data-id="${escapeHtml(project.id)}" role="button" tabindex="0">
        <span class="project-label">${active ? '▦' : '▱'} ${escapeHtml(project.name)}</span>
        <span class="project-count">${project.paperCount}</span>
        <button class="project-menu" data-menu="${escapeHtml(project.id)}" title="项目操作" aria-label="项目操作">⋯</button>
      </div>`;
  }).join('');
  container.querySelectorAll('.project').forEach(el => {
    const id = el.dataset.id;
    const select = () => { if (state.activeProjectId !== id) selectProject(id); };
    el.addEventListener('click', event => {
      if (event.target.closest('.project-menu')) return;
      select();
    });
    el.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(); } });
  });
  container.querySelectorAll('.project-menu').forEach(btn => {
    btn.addEventListener('click', event => {
      event.stopPropagation();
      openProjectActions(btn.dataset.menu, btn);
    });
  });
}

async function selectProject(id) {
  state.activeProjectId = id;
  renderProjects();
  await loadPapers();
}

async function openProjectActions(projectId, anchor) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;
  const menu = $('#projectMenu');
  menu.dataset.projectId = projectId;
  menu.classList.remove('hidden');
  if (anchor) {
    const rect = anchor.getBoundingClientRect();
    menu.style.left = `${Math.min(rect.left, window.innerWidth - 170)}px`;
    menu.style.top = `${rect.bottom + 4}px`;
  }
}

function closeProjectActions() {
  $('#projectMenu').classList.add('hidden');
}

async function createProjectFlow() {
  const name = await openConfirm({
    title: '新建项目',
    message: '项目用于归类论文，名称不能重复。',
    confirmText: '创建',
    input: {
      label: '项目名称',
      placeholder: '例如：强化学习阅读计划',
      validate: async value => {
        if (state.projects.some(p => p.name === value)) return '项目名称已存在';
        return null;
      },
    },
  });
  if (!name) return;
  const project = await runSafely(() => api.createProject(name), '创建项目失败');
  if (!project) return;
  await loadProjects(project.id);
  await loadPapers();
  toast('项目已创建');
}

async function renameProjectFlow(projectId) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;
  const name = await openConfirm({
    title: '重命名项目',
    confirmText: '保存',
    input: { label: '项目名称', value: project.name },
  });
  if (!name || name === project.name) return;
  const updated = await runSafely(() => api.renameProject(projectId, name), '重命名失败');
  if (!updated) return;
  await loadProjects();
  if (projectId === state.activeProjectId) await loadPapers();
  toast('项目已重命名');
}

async function deleteProjectFlow(projectId) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;
  if (state.projects.length <= 1) {
    toast('至少需要保留一个项目', 'error');
    return;
  }
  const ok = await openConfirm({
    title: '删除项目',
    message: `确定删除项目「${project.name}」吗？项目下的论文记录、标注和笔记会一并移除；磁盘上的 PDF 文件不会被删除。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  const result = await runSafely(() => api.deleteProject(projectId), '删除项目失败');
  if (!result) return;
  toast(`已删除项目，移除 ${result.removedPapers} 篇论文记录`);
  await loadProjects();
  await loadPapers();
}

async function loadPapers() {
  const projectId = state.activeProjectId;
  if (!projectId) {
    state.papers = [];
    renderPapers();
    return;
  }
  let papers;
  try {
    papers = await api.listPapers(projectId);
  } catch (error) {
    toast(`读取论文失败：${error?.message || error}`, 'error');
    return;
  }
  if (state.activeProjectId !== projectId) return;
  state.papers = Array.isArray(papers) ? papers : [];
  renderPapers();
}

function visiblePapers() {
  const query = state.search.trim().toLowerCase();
  let list = state.papers.slice();
  if (query) {
    list = list.filter(paper => {
      const haystack = [
        paper.title, paper.titleZh, paper.filename, ...(paper.keywords || []),
        paper.analysis?.problem, paper.analysis?.model,
      ].filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }
  if (state.filter === 'recent') list = list.filter(paper => paper.lastOpenedAt || paper.progressPage > 1);
  if (state.filter === 'annotated') list = list.filter(paper => paper.annotationCount > 0);
  if (state.sort === 'title') list.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'zh-Hans-CN'));
  else list.sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')));
  return list;
}

function statusLabel(paper) {
  const status = paper.analysis?.status || 'pending';
  return STATUS_LABEL[status] || '待分析';
}

function renderPapers() {
  const project = state.projects.find(p => p.id === state.activeProjectId);
  $('#crumbProject').textContent = project ? project.name : '—';
  $('#projectTitle').textContent = project ? project.name : '—';
  $('#paperCount').textContent = state.papers.length;

  const list = visiblePapers();
  const grid = $('#paperGrid');
  const empty = $('#emptyState');
  if (!list.length) {
    grid.innerHTML = '';
    let title = '还没有论文';
    let hint = '点击右上角“添加论文”选择 PDF 文件，或点击左侧“导入文件夹”扫描整个目录。';
    if (state.search.trim()) { title = '没有匹配的论文'; hint = `没有找到包含“${escapeHtml(state.search.trim())}”的论文，请尝试其他关键词。`; }
    else if (state.filter !== 'all') { title = `没有${FILTER_LABEL[state.filter]}的论文`; hint = '切换上方筛选条件查看全部论文。'; }
    empty.innerHTML = `<b>${title}</b>${hint}`;
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  grid.innerHTML = list.map(paper => {
    const status = paper.analysis?.status || 'pending';
    const keywords = (paper.keywords || []).slice(0, 2).join(' · ') || '未分类';
    const cn = paper.titleZh && !/^待校对/.test(paper.titleZh) ? paper.titleZh : '待生成中文标题';
    const reading = paper.progressPage > 1 ? `第 ${paper.progressPage} 页` : '未读';
    const type = /arxiv/i.test(paper.filename) || /^\d{4}\.\d{4,5}/.test(paper.id) ? 'ARXIV' : 'PDF';
    return `
      <article class="paper-card" data-id="${escapeHtml(paper.id)}" tabindex="0">
        <div class="paper-type"><span>PDF · ${type}</span><span class="paper-status ${status}">${statusLabel(paper)}</span></div>
        <div class="card-actions">
          <button data-act="analyze" title="重新分析">分析</button>
          <button data-act="remove" title="从项目移除">移除</button>
          <button data-act="reveal" title="在文件夹中显示">位置</button>
        </div>
        <h3>${escapeHtml(paper.title)}</h3>
        <div class="cn">${escapeHtml(cn)}</div>
        <footer><span>${escapeHtml(keywords)}</span><span>${escapeHtml(reading)}${paper.annotationCount ? ` · ${paper.annotationCount} 标注` : ''}</span></footer>
      </article>`;
  }).join('');
  grid.querySelectorAll('.paper-card').forEach(card => {
    const id = card.dataset.id;
    card.addEventListener('click', event => {
      if (event.target.closest('.card-actions')) return;
      openReader(id);
    });
    card.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.target.closest('.card-actions')) openReader(id);
    });
  });
  grid.querySelectorAll('.card-actions button').forEach(button => {
    button.addEventListener('click', event => {
      event.stopPropagation();
      const paperId = button.closest('.paper-card').dataset.id;
      const act = button.dataset.act;
      if (act === 'analyze') analyzePaperFlow(paperId, button);
      if (act === 'remove') removePaperFlow(paperId);
      if (act === 'reveal') runSafely(() => api.revealPaper(paperId), '无法打开文件位置');
    });
  });
}

async function analyzePaperFlow(paperId, button) {
  if (button) { button.disabled = true; button.textContent = '…'; }
  const result = await runSafely(() => api.analyzePaper(paperId), '启动分析失败');
  if (result) toast('已加入分析队列');
  if (button) { button.disabled = false; button.textContent = '分析'; }
}

async function removePaperFlow(paperId) {
  const paper = state.papers.find(p => p.id === paperId);
  if (!paper) return;
  const ok = await openConfirm({
    title: '移除论文',
    message: `从当前项目移除《${paper.title}》？该论文的标注和笔记会一并移除；磁盘上的 PDF 文件不会被删除。`,
    confirmText: '移除',
    danger: true,
  });
  if (!ok) return;
  const result = await runSafely(() => api.removePaper(state.activeProjectId, paperId), '移除失败');
  if (!result) return;
  toast('已移除论文');
  await loadProjects();
  await loadPapers();
}

/* ------------------------------------------------------------------ */
/* 导入                                                                */
/* ------------------------------------------------------------------ */

function importSummary(result, kind) {
  const parts = [];
  if (result.added?.length) parts.push(`新增 ${result.added.length} 篇`);
  if (result.duplicates?.length) parts.push(`重复 ${result.duplicates.length} 篇（已加入当前项目）`);
  if (result.failed?.length) parts.push(`失败 ${result.failed.length} 个`);
  let summary = parts.join('，') || '没有找到 PDF 文件';
  if (kind === 'folder' && result.folder && result.found > 0) summary += '，已开启自动监听';
  if (result.errors?.length) toast(`${summary}。${result.errors[0]}`, result.failed?.length ? 'error' : 'info');
  else toast(summary);
}

async function importFolderFlow() {
  if (!state.activeProjectId) { toast('请先选择或创建项目', 'error'); return; }
  const button = $('#importFolder');
  button.disabled = true;
  try {
    const result = await runSafely(() => api.pickFolder(state.activeProjectId), '导入文件夹失败');
    if (!result || result.canceled) return;
    importSummary(result, 'folder');
    await loadProjects();
    await loadPapers();
  } finally {
    button.disabled = false;
  }
}

async function importFilesFlow() {
  if (!state.activeProjectId) { toast('请先选择或创建项目', 'error'); return; }
  const result = await runSafely(() => api.pickFiles(state.activeProjectId), '添加论文失败');
  if (!result || result.canceled) return;
  importSummary(result, 'files');
  await loadProjects();
  await loadPapers();
}

/* ------------------------------------------------------------------ */
/* 阅读器                                                              */
/* ------------------------------------------------------------------ */

function destroyPdfDoc(doc) {
  if (!doc || typeof doc.destroy !== 'function') return;
  try {
    const result = doc.destroy();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch { /* ignore */ }
}

function setPdfMessage(message) {
  const el = $('#pdfMessage');
  if (!message) { el.classList.add('hidden'); return; }
  el.textContent = message;
  el.classList.remove('hidden');
}

async function openReader(paperId) {
  const paper = state.papers.find(p => p.id === paperId);
  if (!paper) return;
  const detail = await runSafely(() => api.getPaper(paperId), '打开论文失败');
  if (!detail) return;
  const reader = state.reader;
  reader.open = true;
  reader.paper = { ...paper, ...detail };
  destroyPdfDoc(reader.pdfDoc);
  reader.pdfDoc = null;
  reader.annotations = detail.annotations || [];
  reader.page = detail.progress?.page || 1;
  reader.scale = detail.progress?.zoom || 1.15;
  reader.tab = 'summary';
  reader.noteDirty = false;
  reader.selection = null;
  reader.chatMessages = [];
  reader.chatLoaded = false;
  reader.chatLoading = false;
  reader.chatSending = false;
  reader.chatError = '';
  reader.chatDraft = '';
  reader.renderToken += 1;
  reader.loadingToken += 1;
  $('#readerTitle').textContent = reader.paper.title;
  $('#readerMeta').textContent = reader.paper.filename;
  $('#pageNum').textContent = `${reader.page} / 1`;
  $('#zoomVal').textContent = `${Math.round(reader.scale * 100)}%`;
  $('#reader').classList.remove('hidden');
  $('#annotationLayer').innerHTML = '';
  $('#textLayer').innerHTML = '';
  setPdfMessage('正在加载 PDF…');
  renderAnalysis();
  runSafely(() => api.touchPaper(paperId), '记录打开时间失败');
  await loadPdf();
}

async function loadPdf() {
  const reader = state.reader;
  const token = ++reader.loadingToken;
  try {
    const bytes = await api.readPaperBytes(reader.paper.id);
    if (token !== reader.loadingToken) return;
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes), ...PDF_OPTIONS }).promise;
    if (token !== reader.loadingToken) { destroyPdfDoc(doc); return; }
    reader.pdfDoc = doc;
    if (reader.page > doc.numPages) reader.page = doc.numPages;
    setPdfMessage('');
    await renderPage();
  } catch (error) {
    if (token !== reader.loadingToken) return;
    console.error(error);
    setPdfMessage(`无法打开 PDF：${error?.message || error}`);
  }
}

async function renderPage() {
  const reader = state.reader;
  const doc = reader.pdfDoc;
  if (!doc) return;
  const token = ++reader.renderToken;
  try {
    const page = await doc.getPage(reader.page);
    if (token !== reader.renderToken) return;
    const viewport = page.getViewport({ scale: reader.scale });
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const canvas = $('#pdfCanvas');
    const ctx = canvas.getContext('2d', { alpha: false });
    const outputScale = Math.min(dpr, 2.5);
    canvas.width = Math.ceil(viewport.width * outputScale);
    canvas.height = Math.ceil(viewport.height * outputScale);
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;
    reader.renderTask?.cancel?.();
    const task = page.render({ canvasContext: ctx, viewport, transform });
    reader.renderTask = task;
    await task.promise;
    if (token !== reader.renderToken) return;
    await renderTextLayer(page, viewport, token);
    if (token !== reader.renderToken) return;
    drawAnnotations();
    $('#pageNum').textContent = `${reader.page} / ${doc.numPages}`;
    $('#zoomVal').textContent = `${Math.round(reader.scale * 100)}%`;
    api.saveProgress({ paperId: reader.paper.id, page: reader.page, zoom: reader.scale }).catch(() => {});
  } catch (error) {
    if (error?.name !== 'RenderingCancelledException') console.error(error);
  }
}

async function renderTextLayer(page, viewport, token) {
  const layer = $('#textLayer');
  layer.innerHTML = '';
  layer.style.width = `${Math.floor(viewport.width)}px`;
  layer.style.height = `${Math.floor(viewport.height)}px`;
  layer.style.setProperty('--total-scale-factor', String(viewport.scale));
  layer.style.setProperty('--scale-factor', String(viewport.scale));
  layer.setAttribute('data-main-rotation', String(viewport.rotation));
  const textContent = await page.getTextContent();
  if (token !== state.reader.renderToken) return;
  const textLayer = new pdfjsLib.TextLayer({ textContentSource: textContent, container: layer, viewport });
  await textLayer.render();
}

/* ---------- 标注 ---------- */

function annotationLayerRect(rect, viewport) {
  return { x: rect.x * viewport.width, y: rect.y * viewport.height, w: rect.w * viewport.width, h: rect.h * viewport.height };
}

async function drawAnnotations() {
  const reader = state.reader;
  if (!reader.pdfDoc) return;
  const viewport = (await reader.pdfDoc.getPage(reader.page)).getViewport({ scale: reader.scale });
  const layer = $('#annotationLayer');
  layer.innerHTML = '';
  for (const annotation of reader.annotations) {
    if (annotation.page !== reader.page) continue;
    for (const rect of annotation.rects || []) {
      const div = document.createElement('div');
      div.className = `mark ${annotation.type}`;
      const box = annotation.normalized ? annotationLayerRect(rect, viewport) : rect;
      div.style.left = `${box.x}px`;
      div.style.top = `${box.y}px`;
      div.style.width = `${box.w}px`;
      div.style.height = `${box.h}px`;
      layer.appendChild(div);
    }
  }
  layer.style.width = `${Math.floor(viewport.width)}px`;
  layer.style.height = `${Math.floor(viewport.height)}px`;
}

function selectedText() {
  return window.getSelection()?.toString().trim() || '';
}

function selectionRects() {
  const selection = window.getSelection();
  const range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
  if (!range || !$('#textLayer')?.contains(range.commonAncestorContainer)) return [];
  const base = $('#pdfContainer').getBoundingClientRect();
  const raw = [...range.getClientRects()].filter(r => r.width > 0.5 && r.height > 0.5);
  const containerW = base.width || 1;
  const containerH = base.height || 1;
  return raw.map(rect => ({
    x: (rect.left - base.left) / containerW,
    y: (rect.top - base.top) / containerH,
    w: rect.width / containerW,
    h: rect.height / containerH,
  }));
}

function hideTooltip() {
  $('#selectionTooltip').classList.add('hidden');
}

function showTooltip() {
  const tooltip = $('#selectionTooltip');
  const cached = state.reader.selection;
  if (!cached || !cached.rects.length) { hideTooltip(); return; }
  const container = $('#pdfContainer');
  const containerRect = container.getBoundingClientRect();
  const first = cached.rects[0];
  const left = first.x * containerRect.width;
  const top = first.y * containerRect.height;
  tooltip.style.left = `${Math.max(0, Math.min(left, containerRect.width - 200))}px`;
  tooltip.style.top = `${Math.max(0, top - 40)}px`;
  tooltip.classList.remove('hidden');
}

function captureSelection() {
  const text = selectedText();
  if (!text) {
    if (state.reader.selection) {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) state.reader.selection = null;
    }
    return;
  }
  const rects = selectionRects();
  if (!rects.length) return;
  state.reader.selection = { text, rects, page: state.reader.page };
  showTooltip();
}

async function performAction(action) {
  const reader = state.reader;
  if (!reader.paper) return;
  const liveText = selectedText();
  const cached = reader.selection && reader.selection.page === reader.page ? reader.selection : null;
  const text = liveText || cached?.text || '';
  if (!text) {
    toast('请先在 PDF 文本层选中内容', 'error');
    return;
  }
  if (action === 'translate') {
    const result = await runSafely(() => api.translate(text), '翻译失败');
    if (result) showTranslate(result);
    return;
  }
  const rects = liveText ? selectionRects() : cached?.rects || [];
  if (!rects.length) {
    toast('没有读取到选区坐标，请重新拖选文本后再操作', 'error');
    return;
  }
  const saved = await runSafely(() => api.saveAnnotation({
    paperId: reader.paper.id,
    page: reader.page,
    type: action,
    quote: text,
    rects,
    normalized: true,
  }), '保存标注失败');
  if (!saved) return;
  const list = await runSafely(() => api.getAnnotations(reader.paper.id), '刷新标注失败');
  if (list) reader.annotations = list;
  drawAnnotations();
  if (reader.tab === 'annotations') renderAnalysis();
  window.getSelection()?.removeAllRanges();
  reader.selection = null;
  hideTooltip();
  toast(action === 'highlight' ? '已添加高亮' : '已添加下划线');
}

function showTranslate(result) {
  const body = $('#translateBody');
  $('#translateModal').classList.remove('hidden');
  if (result.ok) {
    body.innerHTML = `<div>${escapeHtml(result.text)}</div><div class="original">原文：${escapeHtml(result.original)}</div>`;
  } else {
    const detail = result.detail ? `\n${result.detail}` : '';
    body.innerHTML = `<div class="error">${escapeHtml(result.text || '翻译失败')}${escapeHtml(detail)}</div><div class="original">原文：${escapeHtml(result.original || '')}</div>`;
  }
}

/* ---------- 分析面板 ---------- */

function block(title, value) {
  return `<div class="analysis-block"><h4>${escapeHtml(title)}</h4><p>${escapeHtml(value || '待补充')}</p></div>`;
}

/* ---------- AI 对话 ---------- */

const CHAT_MAX_INPUT = 8000;

function chatMessageHtml(message) {
  const role = message.role === 'assistant' ? 'assistant' : 'user';
  const label = role === 'assistant' ? 'AI' : '我';
  return `<div class="chat-msg ${role}"><div class="chat-role">${label}</div><div class="chat-bubble">${escapeHtml(message.content)}</div></div>`;
}

function updateChatUI() {
  const reader = state.reader;
  const list = $('#chatMessages');
  if (!list) return;
  if (reader.chatLoading && !reader.chatLoaded) {
    list.innerHTML = '<div class="chat-empty">正在加载对话记录…</div>';
  } else if (!reader.chatMessages.length) {
    list.innerHTML = '<div class="chat-empty">还没有对话。可以问这篇论文的方法、实验设置、公式推导或与基线方法的区别；回答会结合结构化分析和论文全文。</div>';
  } else {
    list.innerHTML = reader.chatMessages.map(chatMessageHtml).join('')
      + (reader.chatSending ? '<div class="chat-msg assistant pending"><div class="chat-role">AI</div><div class="chat-bubble">正在思考…</div></div>' : '');
  }
  const errorEl = $('#chatError');
  if (errorEl) {
    errorEl.textContent = reader.chatError || '';
    errorEl.classList.toggle('hidden', !reader.chatError);
  }
  const sendBtn = $('#chatSend');
  const input = $('#chatInput');
  if (sendBtn) {
    sendBtn.disabled = reader.chatSending;
    sendBtn.textContent = reader.chatSending ? '回答中…' : '发送';
  }
  const clearBtn = $('#chatClear');
  if (clearBtn) clearBtn.disabled = reader.chatSending || !reader.chatMessages.length;
  if (input) input.disabled = reader.chatSending;
  list.scrollTop = list.scrollHeight;
}

async function loadChatHistory() {
  const reader = state.reader;
  const paperId = reader.paper?.id;
  if (!paperId || reader.chatLoaded || reader.chatLoading) return;
  reader.chatLoading = true;
  updateChatUI();
  try {
    const messages = await api.listChatMessages(paperId);
    if (state.reader.paper?.id !== paperId) return;
    reader.chatMessages = Array.isArray(messages) ? messages : [];
    reader.chatLoaded = true;
  } catch (error) {
    console.error(error);
    if (state.reader.paper?.id !== paperId) return;
    reader.chatError = `加载对话记录失败：${error?.message || error}`;
  } finally {
    if (state.reader.paper?.id === paperId) {
      reader.chatLoading = false;
      updateChatUI();
    }
  }
}

async function sendChatMessage() {
  const reader = state.reader;
  const paperId = reader.paper?.id;
  const input = $('#chatInput');
  if (!paperId || !input || reader.chatSending) return;
  const text = input.value.trim();
  if (!text) return;
  if (text.length > CHAT_MAX_INPUT) {
    toast(`问题过长（最多 ${CHAT_MAX_INPUT} 字符）`, 'error');
    return;
  }
  reader.chatSending = true;
  reader.chatError = '';
  const optimistic = { id: `tmp_${Date.now()}`, role: 'user', content: text, createdAt: '' };
  reader.chatMessages.push(optimistic);
  input.value = '';
  reader.chatDraft = '';
  updateChatUI();
  const result = await runSafely(() => api.sendChatMessage(paperId, text), '发送消息失败');
  if (state.reader.paper?.id !== paperId) return;
  reader.chatSending = false;
  if (!result) {
    // IPC 异常：消息未写入数据库，撤回并恢复输入
    reader.chatMessages = reader.chatMessages.filter(m => m.id !== optimistic.id);
    reader.chatError = '发送失败，请检查网络或稍后重试。';
    if (input && !input.value) { input.value = text; reader.chatDraft = text; }
    updateChatUI();
    return;
  }
  if (!result.ok) {
    if (result.saved) {
      if (result.userMessage) Object.assign(optimistic, result.userMessage);
      reader.chatError = result.error || '回答失败，请稍后重试。';
    } else {
      reader.chatMessages = reader.chatMessages.filter(m => m.id !== optimistic.id);
      reader.chatError = result.error || '发送失败，请稍后重试。';
      if (input && !input.value) { input.value = text; reader.chatDraft = text; }
    }
    updateChatUI();
    return;
  }
  if (result.userMessage) Object.assign(optimistic, result.userMessage);
  if (result.assistantMessage) reader.chatMessages.push(result.assistantMessage);
  updateChatUI();
}

async function clearChatMessages() {
  const reader = state.reader;
  const paperId = reader.paper?.id;
  if (!paperId || reader.chatSending || !reader.chatMessages.length) return;
  const ok = await openConfirm({
    title: '清空对话',
    message: '确定清空这篇论文的全部对话记录吗？此操作不可撤销。',
    confirmText: '清空',
    danger: true,
  });
  if (!ok || state.reader.paper?.id !== paperId) return;
  const result = await runSafely(() => api.clearChatMessages(paperId), '清空对话失败');
  if (!result || state.reader.paper?.id !== paperId) return;
  if (!result.ok) { toast(result.error || '清空对话失败', 'error'); return; }
  reader.chatMessages = [];
  reader.chatError = '';
  updateChatUI();
  toast('对话已清空');
}

function renderChat(container) {
  const reader = state.reader;
  const paper = reader.paper;
  container.dataset.chatPaper = paper.id;
  container.innerHTML = `
    <div class="chat-panel">
      <div class="chat-messages" id="chatMessages" role="log" aria-live="polite"></div>
      <div class="chat-error hidden" id="chatError" role="alert"></div>
      <div class="chat-composer">
        <textarea id="chatInput" class="chat-input" rows="3" maxlength="${CHAT_MAX_INPUT}" placeholder="就这篇论文提问…（Enter 发送，Shift+Enter 换行）"></textarea>
        <div class="chat-actions">
          <button id="chatClear" type="button" class="chat-clear">清空对话</button>
          <button id="chatSend" type="button" class="chat-send">发送</button>
        </div>
      </div>
    </div>`;
  const input = $('#chatInput');
  input.value = reader.chatDraft || '';
  input.addEventListener('input', () => { reader.chatDraft = input.value; });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      sendChatMessage();
    }
  });
  $('#chatSend').onclick = () => sendChatMessage();
  $('#chatClear').onclick = () => clearChatMessages();
  updateChatUI();
  loadChatHistory();
}

function renderAnalysis() {
  const reader = state.reader;
  const paper = reader.paper;
  if (!paper) return;
  const analysis = paper.analysis || {};
  const status = analysis.status || 'pending';
  const badge = $('#analysisBadge');
  badge.textContent = STATUS_LABEL[status] || '待分析';
  badge.className = `badge ${status}`;
  $$('.analysis-tabs button').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === reader.tab));
  const container = $('#analysisContent');
  $('.analysis').classList.toggle('chat-mode', reader.tab === 'chat');
  if (reader.tab === 'chat') {
    if (container.querySelector('.chat-panel') && container.dataset.chatPaper === paper.id) {
      updateChatUI();
      return;
    }
    renderChat(container);
    return;
  }
  delete container.dataset.chatPaper;
  if (reader.tab === 'notes') {
    container.innerHTML = `
      <div class="analysis-block">
        <h4>阅读笔记</h4>
        <textarea id="noteEditor" class="note-editor" placeholder="记录你的理解、疑问和复现计划…">${escapeHtml(paper.note?.content || '')}</textarea>
        <button class="note-save" id="noteSave">保存笔记</button>
      </div>`;
    const editor = $('#noteEditor');
    editor.addEventListener('input', () => { reader.noteDirty = true; });
    $('#noteSave').onclick = async () => {
      const content = editor.value;
      const saved = await runSafely(() => api.saveNote(paper.id, content), '保存笔记失败');
      if (!saved) return;
      paper.note = saved;
      reader.noteDirty = false;
      toast('笔记已保存');
    };
    return;
  }
  if (reader.tab === 'keywords') {
    const keywords = analysis.keywords?.length ? analysis.keywords : paper.keywords || [];
    container.innerHTML = `<div class="analysis-block"><h4>可点击关键词</h4><p>点击关键词后筛选项目中的相关论文。</p><div>${keywords.map(k => `<span class="tag keyword-link" data-key="${escapeHtml(k)}">${escapeHtml(k)}</span>`).join('') || '<p>暂无关键词</p>'}</div></div>`;
    container.querySelectorAll('.keyword-link').forEach(el => {
      el.addEventListener('click', () => {
        closeReader();
        state.search = el.dataset.key;
        $('#search').value = state.search;
        renderPapers();
      });
    });
    return;
  }
  if (reader.tab === 'annotations') {
    const items = reader.annotations.filter(a => a.quote || (a.rects || []).length);
    container.innerHTML = items.length
      ? items.map(a => `
          <div class="annotation-item" data-id="${a.id}">
            <header><span>${a.type === 'highlight' ? '高亮' : '下划线'} · 第 ${a.page} 页</span><button data-delete="${a.id}">删除</button></header>
            <blockquote>${escapeHtml(a.quote)}</blockquote>
          </div>`).join('')
      : '<div class="analysis-block"><p>还没有标注。在左侧 PDF 中选中文本后使用“高亮”或“下划线”。</p></div>';
    container.querySelectorAll('[data-delete]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const deleted = await runSafely(() => api.deleteAnnotation(Number(btn.dataset.delete)), '删除标注失败');
        if (!deleted) return;
        reader.annotations = reader.annotations.filter(a => a.id !== Number(btn.dataset.delete));
        drawAnnotations();
        renderAnalysis();
      });
    });
    return;
  }
  const evidence = Array.isArray(analysis.evidence) ? analysis.evidence : [];
  const limitations = Array.isArray(analysis.limitations) ? analysis.limitations : [];
  const keywords = analysis.keywords?.length ? analysis.keywords : paper.keywords || [];
  container.innerHTML = `
    ${status === 'error' ? `<div class="analysis-error">${escapeHtml(analysis.error || 'Agent API 调用失败，请检查 API Base URL、模型名和 Key。')}</div>` : ''}
    ${status === 'pending' ? '<div class="analysis-block"><p>论文正在分析队列中，请稍候…</p></div>' : ''}
    ${block('主要解决问题', analysis.problem)}
    ${block('使用的模型', analysis.model)}
    ${block('训练', analysis.training)}
    ${block('创新点', analysis.innovation)}
    <div class="analysis-block"><h4>任务关键词</h4><div>${keywords.map(k => `<span class="tag">${escapeHtml(k)}</span>`).join('') || '待补充'}</div>
      ${evidence.length ? `<h4 style="margin-top:14px">证据片段</h4>${evidence.map(e => `<div class="evidence-item"><b>[${escapeHtml(e.claim_type)}] ${escapeHtml(e.section || '')} · 第 ${escapeHtml(e.page || '?')} 页</b><br>${escapeHtml(e.quote)}</div>`).join('')}` : ''}
      ${limitations.length ? `<h4 style="margin-top:14px">局限与风险</h4><p>${limitations.map(x => `· ${escapeHtml(x)}`).join('\n')}</p>` : ''}
      <button id="autoAnalyze" class="small-action">重新调用 Agent 分析</button>
    </div>`;
  $('#autoAnalyze').onclick = async () => {
    const btn = $('#autoAnalyze');
    btn.disabled = true;
    btn.textContent = 'Agent 分析中…';
    const result = await runSafely(() => api.analyzePaper(paper.id), '启动分析失败');
    if (!result) { btn.disabled = false; btn.textContent = '重新调用 Agent 分析'; }
  };
}

function refreshReaderData() {
  const reader = state.reader;
  if (!reader.open || !reader.paper) return;
  const fresh = state.papers.find(p => p.id === reader.paper.id);
  if (!fresh) return;
  reader.paper = { ...reader.paper, ...fresh };
  // 正在编辑笔记时不要重绘，避免丢失未保存内容
  if (reader.tab === 'notes' && reader.noteDirty) return;
  renderAnalysis();
}

function onAnalysisState({ paperId, status, error }) {
  const reader = state.reader;
  if (reader.open && reader.paper?.id === paperId) {
    reader.paper.analysis = { ...(reader.paper.analysis || {}), status, error: error || '' };
    if (status === 'agent' || status === 'heuristic-draft' || status === 'error') {
      api.getPaper(paperId).then(detail => {
        if (state.reader.paper?.id !== paperId) return;
        state.reader.paper.analysis = detail.analysis;
        state.reader.paper.keywords = detail.keywords;
        renderAnalysis();
      }).catch(() => {});
    } else {
      renderAnalysis();
    }
  }
  const idx = state.papers.findIndex(p => p.id === paperId);
  if (idx >= 0) {
    state.papers[idx] = { ...state.papers[idx], analysis: { ...(state.papers[idx].analysis || {}), status, error: error || '' } };
    renderPapers();
  }
}

function closeReader() {
  const reader = state.reader;
  if (reader.noteDirty) toast('笔记尚未保存');
  reader.open = false;
  destroyPdfDoc(reader.pdfDoc);
  reader.pdfDoc = null;
  reader.paper = null;
  reader.selection = null;
  $('#reader').classList.add('hidden');
  hideTooltip();
  loadPapers();
}

/* ---------- 阅读器工具栏 ---------- */

function setupReaderControls() {
  $('#back').onclick = closeReader;
  $('#closeReader').onclick = closeReader;
  $('#prevPage').onclick = () => {
    if (state.reader.pdfDoc && state.reader.page > 1) { state.reader.page -= 1; renderPage(); }
  };
  $('#nextPage').onclick = () => {
    const doc = state.reader.pdfDoc;
    if (doc && state.reader.page < doc.numPages) { state.reader.page += 1; renderPage(); }
  };
  $('#zoomIn').onclick = () => { state.reader.scale = Math.min(4, +(state.reader.scale + 0.15).toFixed(2)); renderPage(); };
  $('#zoomOut').onclick = () => { state.reader.scale = Math.max(0.4, +(state.reader.scale - 0.15).toFixed(2)); renderPage(); };
  $('#fitWidth').onclick = async () => {
    const doc = state.reader.pdfDoc;
    if (!doc) return;
    const page = await doc.getPage(state.reader.page);
    const base = page.getViewport({ scale: 1 });
    const available = $('#pdfScroll').clientWidth - 32;
    state.reader.scale = Math.min(4, Math.max(0.4, available / base.width));
    renderPage();
  };
  $('#translate').onclick = () => performAction('translate');
  $('#highlight').onclick = () => performAction('highlight');
  $('#underline').onclick = () => performAction('underline');
  $$('#selectionTooltip button').forEach(btn => btn.addEventListener('click', () => performAction(btn.dataset.action)));
  $('#exportNote').onclick = exportReaderMarkdown;
  $$('.analysis-tabs button').forEach(btn => btn.addEventListener('click', () => {
    state.reader.tab = btn.dataset.tab;
    renderAnalysis();
  }));
  $('#pdfScroll').addEventListener('scroll', () => { if (state.reader.selection) hideTooltip(); }, { passive: true });
  $('#pdfContainer').addEventListener('mouseup', () => setTimeout(captureSelection, 0));
  $('#pdfContainer').addEventListener('keyup', () => setTimeout(captureSelection, 0));
  $('#pdfCanvas').addEventListener('click', event => {
    if (!event.target.closest('#selectionTooltip') && !selectedText()) hideTooltip();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      hideTooltip();
      closeProjectActions();
      $('#translateModal').classList.add('hidden');
      if (!$('#confirmModal').classList.contains('hidden')) $('#confirmCancel').click();
      if (!$('#settingsModal').classList.contains('hidden')) closeSettings();
    }
    if (!state.reader.open) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); $('#nextPage').click(); }
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); $('#prevPage').click(); }
  });
  setupPaneResize();
}

function setupPaneResize() {
  const divider = $('#paneDivider');
  const body = document.querySelector('.reader-body');
  if (!divider || !body) return;
  const MIN_ANALYSIS = 280;
  const MAX_ANALYSIS = 680;
  const MIN_PDF = 360;
  const DIVIDER = 7;
  let dragging = false;
  let activePointerId = null;

  const bounds = () => {
    const viewport = body.getBoundingClientRect().width || window.innerWidth;
    const max = Math.max(MIN_ANALYSIS, Math.min(MAX_ANALYSIS, viewport - MIN_PDF - DIVIDER));
    return { min: MIN_ANALYSIS, max, viewport };
  };
  const applyWidth = width => {
    const { min, max } = bounds();
    const clamped = Math.round(Math.max(min, Math.min(max, width)));
    body.style.setProperty('--analysis-width', `${clamped}px`);
    divider.setAttribute('aria-valuenow', String(clamped));
    return clamped;
  };
  const widthFromX = clientX => bounds().viewport - clientX;
  const stop = () => {
    if (!dragging) return;
    dragging = false;
    if (activePointerId !== null) {
      try {
        if (divider.hasPointerCapture?.(activePointerId)) divider.releasePointerCapture(activePointerId);
      } catch { /* ignore */ }
    }
    activePointerId = null;
    divider.classList.remove('dragging');
    document.body.classList.remove('resizing-pane');
  };

  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    activePointerId = event.pointerId;
    divider.classList.add('dragging');
    document.body.classList.add('resizing-pane');
    try { divider.setPointerCapture?.(event.pointerId); } catch { /* 依赖 window 监听兜底 */ }
  });
  // 指针捕获在部分 Electron/Chromium 环境下可能不生效，始终在 window 上监听兜底
  window.addEventListener('pointermove', event => {
    if (!dragging) return;
    if (activePointerId !== null && event.pointerId !== activePointerId) return;
    applyWidth(widthFromX(event.clientX));
  });
  window.addEventListener('pointerup', event => {
    if (activePointerId !== null && event.pointerId !== activePointerId) return;
    stop();
  });
  window.addEventListener('pointercancel', event => {
    if (activePointerId !== null && event.pointerId !== activePointerId) return;
    stop();
  });
  window.addEventListener('blur', stop);

  divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-orientation', 'vertical');
  divider.setAttribute('aria-label', '调整分析面板宽度');
  divider.setAttribute('tabindex', '0');
  divider.setAttribute('aria-valuemin', String(MIN_ANALYSIS));
  divider.setAttribute('aria-valuemax', String(MAX_ANALYSIS));
  divider.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = document.querySelector('.analysis')?.getBoundingClientRect().width || 390;
    const { min, max } = bounds();
    let next = current;
    if (event.key === 'ArrowLeft') next = current + 20;
    if (event.key === 'ArrowRight') next = current - 20;
    if (event.key === 'Home') next = min;
    if (event.key === 'End') next = max;
    applyWidth(next);
  });

  // 窗口缩放后确保分析栏不会把 PDF 区域挤到最小宽度以下
  window.addEventListener('resize', () => {
    const current = parseFloat(body.style.getPropertyValue('--analysis-width'));
    if (Number.isFinite(current)) applyWidth(current);
  });
}

async function exportReaderMarkdown() {
  const reader = state.reader;
  const paper = reader.paper;
  if (!paper) return;
  const analysis = paper.analysis || {};
  const annotations = reader.annotations || [];
  const lines = [
    `# ${paper.title}`,
    '',
    paper.titleZh && !/^待校对/.test(paper.titleZh) ? `> 中文标题：${paper.titleZh}` : '',
    `> 文件：${paper.filename}`,
    `> 路径：${paper.path}`,
    `> 分析状态：${STATUS_LABEL[analysis.status || 'pending'] || '待分析'}`,
    '',
    '## 主要解决问题', analysis.problem || '待补充', '',
    '## 使用的模型', analysis.model || '待补充', '',
    '## 训练', analysis.training || '待补充', '',
    '## 创新点', analysis.innovation || '待补充', '',
    '## 任务关键词', ...(analysis.keywords || paper.keywords || []).map(k => `- ${k}`), '',
    '## 阅读笔记', paper.note?.content || '（无）', '',
    '## 标注', ...(annotations.length ? annotations.map(a => `- [${a.type}] 第 ${a.page} 页：${a.quote}`) : ['（无）']), '',
  ].filter(line => line !== undefined);
  const markdown = lines.join('\n');
  const filename = `${paper.filename.replace(/\.pdf$/i, '')}-精读.md`;
  const result = await runSafely(() => api.saveExport(filename, markdown), '导出失败');
  if (!result || result.canceled) return;
  toast(`已导出：${result.filePath}`);
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

async function openSettings() {
  const old = await runSafely(() => api.getSettings(), '读取设置失败');
  if (!old) return;
  $('#apiKeyInput').value = '';
  $('#apiKeyInput').placeholder = old.configured ? '已配置，留空则保持原 Key' : 'sk-...';
  $('#modelInput').value = old.model || 'gpt-4o-mini';
  $('#baseUrlInput').value = old.baseUrl || 'https://api.openai.com/v1';
  $('#translationProviderInput').value = old.translationProvider || (old.configured ? 'api' : 'argos');
  $('#settingsError').classList.add('hidden');
  $('#settingsModal').classList.remove('hidden');
}

function closeSettings() {
  $('#settingsModal').classList.add('hidden');
}

function settingsFormValues() {
  return {
    apiKey: $('#apiKeyInput').value.trim(),
    model: $('#modelInput').value.trim(),
    baseUrl: $('#baseUrlInput').value.trim(),
    translationProvider: $('#translationProviderInput').value,
    oldKeyConfigured: $('#apiKeyInput').placeholder.includes('已配置'),
  };
}

async function saveSettingsFlow() {
  const { apiKey, model, baseUrl, translationProvider, oldKeyConfigured } = settingsFormValues();
  const payload = { model, baseUrl, translationProvider };
  if (apiKey) payload.apiKey = apiKey;
  if (!apiKey && !oldKeyConfigured) payload.clearKey = true;
  const result = await runSafely(() => api.saveSettings(payload), '保存设置失败');
  if (!result) return;
  if (!result.ok) {
    const el = $('#settingsError');
    el.textContent = result.error || '保存失败';
    el.classList.remove('hidden');
    return;
  }
  closeSettings();
  toast('设置已保存');
  await loadStorageLabel();
}

async function testSettingsFlow() {
  const { apiKey, model, baseUrl, translationProvider } = settingsFormValues();
  const errorEl = $('#settingsError');
  errorEl.classList.add('hidden');
  if (apiKey) {
    const saved = await runSafely(() => api.saveSettings({ apiKey, model, baseUrl, translationProvider }), '保存设置失败');
    if (!saved) return;
    if (!saved.ok) {
      errorEl.textContent = saved.error || '保存设置失败';
      errorEl.classList.remove('hidden');
      return;
    }
  }
  toast('正在测试连接…');
  const result = await runSafely(() => api.testApi(), '测试失败');
  if (!result) return;
  if (result.ok) toast(`API 连接成功（模型：${result.model || '未知'}）`);
  else toast(`API 连接失败：${result.error}`, 'error');
}

async function loadStorageLabel() {
  try {
    const status = await api.dbStatus();
    const label = status?.mode === 'sqlite' ? '本地' : '未落盘';
    $('#storageLabel').textContent = label;
    const dot = document.querySelector('.sidebar-bottom .dot');
    dot?.classList.toggle('warn', status?.mode !== 'sqlite');
  } catch { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */

async function showHealthBanner() {
  if (!api) {
    document.body.insertAdjacentHTML('afterbegin', '<div class="health-banner">未检测到 Electron 预加载接口，请通过 npm start 启动应用。</div>');
    return;
  }
  const check = await runSafely(() => api.selfCheck(), '自检失败');
  if (!check) return;
  const failed = (check.checks || []).filter(item => !item.ok);
  if (!failed.length) return;
  document.body.insertAdjacentHTML('afterbegin', `<div class="health-banner">软件自检发现问题：${escapeHtml(failed[0].name)} — ${escapeHtml(failed[0].detail)}<button id="healthDetail">查看详情</button></div>`);
  const button = document.querySelector('#healthDetail');
  if (button) button.onclick = () => openConfirm({
    title: '自检详情',
    message: failed.map(item => `${item.name}：${item.detail}`).join('\n'),
    confirmText: '知道了',
  });
}

function setupGlobalEvents() {
  $('#addProject').onclick = createProjectFlow;
  $('#importFolder').onclick = importFolderFlow;
  $('#importFiles').onclick = importFilesFlow;
  $('#addPaper').onclick = importFilesFlow;
  $('#settings').onclick = openSettings;
  $('#settingsClose').onclick = closeSettings;
  $('#settingsCancel').onclick = closeSettings;
  $('#settingsSave').onclick = saveSettingsFlow;
  $('#settingsTest').onclick = testSettingsFlow;
  $('#settingsModal').addEventListener('click', event => { if (event.target.id === 'settingsModal') closeSettings(); });
  $('#translateClose').onclick = () => $('#translateModal').classList.add('hidden');
  $('#translateModal').addEventListener('click', event => { if (event.target.id === 'translateModal') $('#translateModal').classList.add('hidden'); });
  $$('#filterTabs button').forEach(btn => btn.addEventListener('click', () => {
    state.filter = btn.dataset.filter;
    $$('#filterTabs button').forEach(x => x.classList.toggle('active', x === btn));
    renderPapers();
  }));
  $('#sort').addEventListener('change', event => { state.sort = event.target.value; renderPapers(); });
  $('#search').addEventListener('input', debounce(event => { state.search = event.target.value; renderPapers(); }, 120));
  api?.onAnalysisState(payload => onAnalysisState(payload));
  api?.onLibraryChanged(payload => {
    if (payload?.projectId === state.activeProjectId) loadPapers();
    loadProjects();
  });
  api?.onMenuAction(action => {
    if (action === 'import-folder') importFolderFlow();
    if (action === 'import-files') importFilesFlow();
  });
  const projectMenu = $('#projectMenu');
  projectMenu.querySelector('[data-act="rename"]').addEventListener('click', () => {
    const id = projectMenu.dataset.projectId;
    closeProjectActions();
    renameProjectFlow(id);
  });
  projectMenu.querySelector('[data-act="delete"]').addEventListener('click', () => {
    const id = projectMenu.dataset.projectId;
    closeProjectActions();
    deleteProjectFlow(id);
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('#projectMenu') && !event.target.closest('.project-menu')) closeProjectActions();
  });
  window.addEventListener('resize', closeProjectActions);
  $('#pdfScroll').addEventListener('scroll', closeProjectActions, { passive: true });
}

async function init() {
  await showHealthBanner();
  if (!api) return;
  await loadStorageLabel();
  await runSafely(() => loadProjects(), '读取项目失败');
  await runSafely(() => loadPapers(), '读取论文失败');
  setupGlobalEvents();
  setupReaderControls();
  state.watchedFolders = await runSafely(() => api.listWatchedFolders(), '读取监听目录失败') || [];
  // 轮询刷新分析状态，作为事件推送的兜底
  setInterval(async () => {
    if (document.hidden || !state.activeProjectId) return;
    try {
      const papers = await api.listPapers(state.activeProjectId);
      const changed = JSON.stringify(papers.map(p => [p.id, p.analysis.status, p.titleZh])) !== JSON.stringify(state.papers.map(p => [p.id, p.analysis.status, p.titleZh]));
      if (changed) {
        state.papers = papers;
        renderPapers();
        refreshReaderData();
      }
    } catch { /* ignore */ }
  }, 4000);
}

// 供测试脚本调用的调试入口
window.__paperAtlas = { state, loadProjects, loadPapers, openReader, closeReader };

init().catch(error => {
  console.error(error);
  const grid = $('#paperGrid');
  if (grid) grid.innerHTML = `<div class="empty-state"><b>初始化失败</b>${escapeHtml(error?.message || String(error))}</div>`;
});
