'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDatabase, DEFAULT_PROJECT_NAMES } = require('../../src/database');

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-db-test-'));
  const file = path.join(dir, 'test.sqlite');
  const db = openDatabase(file);
  return { db, dir, file };
}

function cleanup({ db, dir }) {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function seedPaper(db, id = 'p1', sha = 'a'.repeat(64)) {
  db.insertPaper({
    id,
    filePath: `/tmp/${id}.pdf`,
    filename: `${id}.pdf`,
    sha256: sha,
    size: 1024,
    mtime: 1,
    title: `Paper ${id}`,
    keywords: ['强化学习'],
  });
  return id;
}

test('默认项目在空库中创建且名称正确', () => {
  const ctx = freshDb();
  try {
    const projects = ctx.db.listProjects();
    assert.deepEqual(projects.map(p => p.name), DEFAULT_PROJECT_NAMES);
  } finally { cleanup(ctx); }
});

test('项目创建、重名拒绝、重命名、删除', () => {
  const ctx = freshDb();
  try {
    const created = ctx.db.createProject('测试项目');
    assert.equal(created.name, '测试项目');
    assert.throws(() => ctx.db.createProject('测试项目'), /已存在/);
    assert.throws(() => ctx.db.createProject('   '), /不能为空/);
    assert.throws(() => ctx.db.createProject('x'.repeat(81)), /80/);

    const renamed = ctx.db.renameProject(created.id, '新名字');
    assert.equal(renamed.name, '新名字');
    assert.throws(() => ctx.db.renameProject('missing', 'x'), /不存在/);

    const paperId = seedPaper(ctx.db, 'p1');
    ctx.db.addPaperToProject(created.id, paperId);
    const result = ctx.db.deleteProject(created.id);
    assert.equal(result.removedPapers, 1);
    assert.equal(ctx.db.listProjects().some(p => p.id === created.id), false);
    // 孤立的论文记录及其分析/标注等应被清理
    assert.equal(ctx.db.getPaperRow(paperId), null);
    assert.equal(ctx.db.getAnalysis(paperId), null);
  } finally { cleanup(ctx); }
});

test('至少保留一个项目', () => {
  const ctx = freshDb();
  try {
    const projects = ctx.db.listProjects();
    ctx.db.deleteProject(projects[0].id);
    ctx.db.deleteProject(projects[1].id);
    assert.throws(() => ctx.db.deleteProject(ctx.db.listProjects()[0].id), /至少需要保留一个/);
  } finally { cleanup(ctx); }
});

test('论文插入、去重索引、项目关联与移除', () => {
  const ctx = freshDb();
  try {
    const projectId = ctx.db.listProjects()[0].id;
    seedPaper(ctx.db, 'p1');
    assert.throws(() => seedPaper(ctx.db, 'p2', 'a'.repeat(64)), /UNIQUE/i);
    assert.equal(ctx.db.findPaperBySha('a'.repeat(64)).id, 'p1');

    ctx.db.addPaperToProject(projectId, 'p1');
    // 重复加入幂等
    ctx.db.addPaperToProject(projectId, 'p1');
    assert.equal(ctx.db.listPapers(projectId).length, 1);
    assert.equal(ctx.db.isPaperInProject(projectId, 'p1'), true);

    const progress = ctx.db.saveProgress('p1', 3, 1.5);
    assert.equal(progress.page, 3);
    ctx.db.saveNote('p1', '我的笔记');
    ctx.db.saveAnnotation({ paperId: 'p1', page: 1, type: 'highlight', quote: 'q', rects: [{ x: 0, y: 0, w: 1, h: 1 }], normalized: true });

    ctx.db.removePaperFromProject(projectId, 'p1');
    assert.equal(ctx.db.getPaperRow('p1'), null);
    assert.equal(ctx.db.getNote('p1').content, '');
    assert.equal(ctx.db.getProgress('p1').page, 1);
    assert.equal(ctx.db.getAnnotations('p1').length, 0);
  } finally { cleanup(ctx); }
});

test('分析记录保存、读取、pending 列表与状态归一化', () => {
  const ctx = freshDb();
  try {
    const projectId = ctx.db.listProjects()[0].id;
    seedPaper(ctx.db, 'p1');
    ctx.db.addPaperToProject(projectId, 'p1');
    ctx.db.saveAnalysis({
      paperId: 'p1', problem: 'P', model: 'M', training: 'T', innovation: 'I',
      keywords: ['a', 'b'], evidence: [{ section: 's', page: '1', quote: 'q', claim_type: 'paper' }],
      limitations: ['l'], status: 'heuristic-draft', error: '',
    });
    const got = ctx.db.getAnalysis('p1');
    assert.equal(got.problem, 'P');
    assert.deepEqual(got.keywords, ['a', 'b']);
    assert.equal(got.evidence[0].claim_type, 'paper');
    assert.equal(ctx.db.listPendingAnalysisIds().includes('p1'), false);

    ctx.db.saveAnalysis({ paperId: 'p1', status: 'pending' });
    assert.deepEqual(ctx.db.listPendingAnalysisIds(), ['p1']);

    // 非法状态回落为 pending，防止渲染层 class 注入
    ctx.db.raw.prepare("UPDATE analysis SET status = 'evil\" class=x' WHERE paper_id = 'p1'").run();
    assert.equal(ctx.db.getAnalysis('p1').status, 'pending');
    assert.equal(ctx.db.listPapers(projectId)[0].analysis.status, 'pending');
  } finally { cleanup(ctx); }
});

test('标注校验：页码、类型、rects 与 quote 长度', () => {
  const ctx = freshDb();
  try {
    seedPaper(ctx.db, 'p1');
    assert.throws(() => ctx.db.saveAnnotation({ paperId: 'p1', page: 0, type: 'highlight' }), /页码/);
    assert.throws(() => ctx.db.saveAnnotation({ paperId: 'p1', page: 1, type: 'circle' }), /类型/);
    assert.throws(() => ctx.db.saveAnnotation({ paperId: 'missing', page: 1, type: 'highlight' }), /FOREIGN KEY/i);
    const saved = ctx.db.saveAnnotation({
      paperId: 'p1', page: 2, type: 'underline', quote: 'x'.repeat(10000),
      rects: Array.from({ length: 500 }, (_, i) => ({ x: i, y: 0, w: 1, h: 1 })), normalized: true,
    });
    const list = ctx.db.getAnnotations('p1');
    assert.equal(list.length, 1);
    assert.ok(list[0].quote.length <= 8000);
    assert.ok(list[0].rects.length <= 300);
    assert.equal(ctx.db.saveAnnotation({ paperId: 'p1', page: 1, type: 'highlight', quote: 'ok' }).id > saved.id, true);
    ctx.db.deleteAnnotation(saved.id);
    assert.equal(ctx.db.getAnnotations('p1').length, 1);
  } finally { cleanup(ctx); }
});

test('阅读进度与笔记的边界处理', () => {
  const ctx = freshDb();
  try {
    seedPaper(ctx.db, 'p1');
    const p = ctx.db.saveProgress('p1', -5, 999);
    assert.equal(p.page, 1);
    assert.equal(p.zoom, 5);
    const p2 = ctx.db.saveProgress('p1', 2.9, 0.01);
    assert.equal(p2.page, 2);
    assert.equal(p2.zoom, 0.3);
    assert.equal(ctx.db.getProgress('p1').page, 2);

    const longNote = 'n'.repeat(300000);
    const saved = ctx.db.saveNote('p1', longNote);
    assert.ok(saved.content.length <= 200000);
  } finally { cleanup(ctx); }
});

test('app_meta 读写与覆盖', () => {
  const ctx = freshDb();
  try {
    assert.equal(ctx.db.getMeta('k'), null);
    ctx.db.setMeta('k', 'v1');
    ctx.db.setMeta('k', 'v2');
    assert.equal(ctx.db.getMeta('k'), 'v2');
    ctx.db.setMeta('k', null);
    assert.equal(ctx.db.getMeta('k'), '');
  } finally { cleanup(ctx); }
});

test('列表查询排序与计数', () => {
  const ctx = freshDb();
  try {
    const projectId = ctx.db.listProjects()[0].id;
    seedPaper(ctx.db, 'p1');
    seedPaper(ctx.db, 'p2', 'b'.repeat(64));
    ctx.db.addPaperToProject(projectId, 'p1');
    ctx.db.addPaperToProject(projectId, 'p2');
    ctx.db.saveAnnotation({ paperId: 'p2', page: 1, type: 'highlight', quote: 'q' });
    const rows = ctx.db.listPapers(projectId);
    assert.equal(rows.length, 2);
    assert.equal(rows.find(r => r.id === 'p2').annotationCount, 1);
    assert.equal(ctx.db.listProjects().find(p => p.id === projectId).paperCount, 2);
  } finally { cleanup(ctx); }
});

test('聊天记录保存、读取、清空与长度/角色校验', () => {
  const ctx = freshDb();
  try {
    seedPaper(ctx.db, 'p1');
    assert.deepEqual(ctx.db.listChatMessages('p1'), []);
    assert.throws(() => ctx.db.addChatMessage({ paperId: 'p1', role: 'system', content: 'x' }), /角色/);
    assert.throws(() => ctx.db.addChatMessage({ paperId: 'p1', role: 'user', content: '   ' }), /不能为空/);
    assert.throws(() => ctx.db.addChatMessage({ paperId: 'missing', role: 'user', content: 'hi' }), /FOREIGN KEY/i);

    const first = ctx.db.addChatMessage({ paperId: 'p1', role: 'user', content: ' 论文用了什么方法？ ' });
    assert.equal(first.role, 'user');
    assert.equal(first.content, '论文用了什么方法？');
    const second = ctx.db.addChatMessage({ paperId: 'p1', role: 'assistant', content: 'a'.repeat(40000) });
    assert.equal(second.content.length, 30000);

    const list = ctx.db.listChatMessages('p1');
    assert.equal(list.length, 2);
    assert.equal(list[0].content, '论文用了什么方法？');
    assert.equal(list[1].role, 'assistant');
    assert.ok(list[0].createdAt);

    assert.equal(ctx.db.clearChatMessages('p1'), 2);
    assert.deepEqual(ctx.db.listChatMessages('p1'), []);
  } finally { cleanup(ctx); }
});

test('删除论文时同时清理聊天记录', () => {
  const ctx = freshDb();
  try {
    const projectId = ctx.db.listProjects()[0].id;
    seedPaper(ctx.db, 'p1');
    ctx.db.addPaperToProject(projectId, 'p1');
    ctx.db.addChatMessage({ paperId: 'p1', role: 'user', content: '你好' });
    ctx.db.removePaperFromProject(projectId, 'p1');
    assert.equal(ctx.db.getPaperRow('p1'), null);
    assert.deepEqual(ctx.db.listChatMessages('p1'), []);
    assert.equal(ctx.db.raw.prepare('SELECT COUNT(*) AS c FROM chat_messages').get().c, 0);
  } finally { cleanup(ctx); }
});
