'use strict';

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && typeof result === 'object' && typeof result.__error === 'string') {
    throw new Error(result.__error);
  }
  return result;
}

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('paperAPI', {
  // 状态与设置
  dbStatus: () => invoke('db-status'),
  selfCheck: () => invoke('self-check'),
  getSettings: () => invoke('get-settings'),
  saveSettings: values => invoke('save-settings', values),
  testApi: () => invoke('test-api'),

  // 项目
  listProjects: () => invoke('projects:list'),
  createProject: name => invoke('projects:create', name),
  renameProject: (id, name) => invoke('projects:rename', id, name),
  deleteProject: id => invoke('projects:delete', id),

  // 论文
  listPapers: projectId => invoke('papers:list', projectId),
  getPaper: paperId => invoke('papers:get', paperId),
  readPaperBytes: paperId => invoke('papers:read-bytes', paperId),
  openExternal: paperId => invoke('papers:open-external', paperId),
  revealPaper: paperId => invoke('papers:reveal', paperId),
  touchPaper: paperId => invoke('papers:touch', paperId),
  analyzePaper: paperId => invoke('papers:analyze', paperId),
  removePaper: (projectId, paperId) => invoke('papers:remove', projectId, paperId),

  // 导入与监听
  pickFolder: projectId => invoke('import:pick-folder', projectId),
  pickFiles: projectId => invoke('import:pick-files', projectId),
  importPaths: (projectId, paths) => invoke('import:paths', projectId, paths),
  listWatchedFolders: () => invoke('watch:list'),
  removeWatchedFolder: folder => invoke('watch:remove', folder),

  // 标注、进度、笔记
  getAnnotations: paperId => invoke('annotations:list', paperId),
  saveAnnotation: annotation => invoke('annotations:save', annotation),
  deleteAnnotation: id => invoke('annotations:delete', id),
  getProgress: paperId => invoke('progress:get', paperId),
  saveProgress: data => invoke('progress:save', data),
  getNote: paperId => invoke('notes:get', paperId),
  saveNote: (paperId, content) => invoke('notes:save', paperId, content),

  // 翻译
  translate: text => invoke('translate', text),

  // 论文 AI 对话
  listChatMessages: paperId => invoke('chat:history', paperId),
  sendChatMessage: (paperId, content) => invoke('chat:send', paperId, content),
  clearChatMessages: paperId => invoke('chat:clear', paperId),

  // 导出
  saveExport: (filename, content) => invoke('export:save', filename, content),

  // 事件
  onAnalysisState: callback => subscribe('analysis-state', callback),
  onLibraryChanged: callback => subscribe('library-changed', callback),
  onMenuAction: callback => subscribe('menu-action', callback),
});
