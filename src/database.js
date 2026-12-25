'use strict';

const DEFAULT_PROJECT_NAMES = ['灵巧手与强化学习', 'VLA 与机器人学习', '待读论文'];
const ANALYSIS_STATUSES = ['pending', 'agent', 'heuristic-draft', 'error'];
const MAX_QUOTE_LENGTH = 8000;
const MAX_NOTE_LENGTH = 200000;
const MAX_RECTS = 300;
const MAX_KEYWORDS = 32;
const MAX_CHAT_LENGTH = 30000;
const CHAT_ROLES = ['user', 'assistant'];

function normalizeStatus(status) {
  return ANALYSIS_STATUSES.includes(status) ? status : 'pending';
}

function toStringArray(value, limit = 50) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string' && item.trim()).slice(0, limit);
}

function sanitizeRects(rects) {
  if (!Array.isArray(rects)) return [];
  return rects
    .filter(rect => rect && typeof rect === 'object')
    .slice(0, MAX_RECTS)
    .map(rect => ({
      x: Number(rect.x) || 0,
      y: Number(rect.y) || 0,
      w: Math.max(0, Number(rect.w) || 0),
      h: Math.max(0, Number(rect.h) || 0),
    }))
    .filter(rect => rect.w > 0 && rect.h > 0);
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function openRawSqlite(file) {
  const errors = [];
  for (const driver of ['node:sqlite', 'better-sqlite3']) {
    try {
      if (driver === 'node:sqlite') {
        const { DatabaseSync } = require('node:sqlite');
        return { raw: new DatabaseSync(file), driver };
      }
      const BetterSqlite3 = require('better-sqlite3');
      return { raw: new BetterSqlite3(file), driver };
    } catch (error) {
      errors.push(`${driver}: ${error.message}`);
    }
  }
  throw new Error(`无法加载 SQLite 驱动（${errors.join('; ')}）`);
}

class Database {
  constructor(raw, driver, file) {
    this.raw = raw;
    this.driver = driver;
    this.file = file;
    this.raw.exec('PRAGMA foreign_keys = ON');
    try { this.raw.exec('PRAGMA journal_mode = WAL'); } catch { /* 某些文件系统不支持 WAL，忽略 */ }
    this.migrate();
  }

  migrate() {
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS papers (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        filename TEXT NOT NULL,
        sha256 TEXT,
        size INTEGER,
        mtime REAL,
        title TEXT,
        title_zh TEXT,
        keywords TEXT NOT NULL DEFAULT '[]',
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_opened_at TEXT
      );
      CREATE TABLE IF NOT EXISTS project_papers (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (project_id, paper_id)
      );
      CREATE TABLE IF NOT EXISTS analysis (
        paper_id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,
        problem TEXT,
        model TEXT,
        training TEXT,
        innovation TEXT,
        keywords TEXT NOT NULL DEFAULT '[]',
        evidence TEXT NOT NULL DEFAULT '[]',
        limitations TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT NOT NULL DEFAULT '',
        generated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS annotations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        page INTEGER NOT NULL,
        type TEXT NOT NULL,
        quote TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#ffe66d',
        rects TEXT NOT NULL DEFAULT '[]',
        normalized INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS reading_progress (
        paper_id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,
        page INTEGER NOT NULL DEFAULT 1,
        zoom REAL NOT NULL DEFAULT 1.15,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS notes (
        paper_id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,
        content TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    this.ensureColumn('analysis', 'evidence', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('analysis', 'limitations', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('analysis', 'status', "TEXT NOT NULL DEFAULT 'pending'");
    this.ensureColumn('analysis', 'error', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('analysis', 'generated_at', 'TEXT');
    this.ensureColumn('annotations', 'normalized', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('annotations', 'note', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('papers', 'keywords', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('papers', 'title_zh', 'TEXT');
    this.ensureColumn('papers', 'last_opened_at', 'TEXT');
    this.raw.exec('CREATE INDEX IF NOT EXISTS idx_annotations_paper ON annotations(paper_id)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS idx_project_papers_project ON project_papers(project_id)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS idx_chat_messages_paper ON chat_messages(paper_id, id)');
    this.raw.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_papers_sha ON papers(sha256) WHERE sha256 IS NOT NULL');
  }

  ensureColumn(table, column, definition) {
    try {
      const columns = this.raw.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
      if (!columns.includes(column)) this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch { /* 表不存在时由 CREATE TABLE 处理 */ }
  }

  transaction(fn) {
    this.raw.exec('BEGIN');
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.raw.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  close() {
    try { this.raw.close(); } catch { /* ignore */ }
  }

  status() {
    return { mode: 'sqlite', driver: this.driver, file: this.file };
  }

  /* ---------- app meta ---------- */

  getMeta(key) {
    const row = this.raw.prepare('SELECT value FROM app_meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.raw.prepare(`
      INSERT INTO app_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value ?? ''));
    return true;
  }

  listAllPaperPaths() {
    return this.raw.prepare('SELECT file_path FROM papers').all().map(row => row.file_path);
  }

  listPendingAnalysisIds() {
    return this.raw.prepare("SELECT paper_id FROM analysis WHERE status = 'pending'").all().map(row => row.paper_id);
  }

  /* ---------- projects ---------- */

  listProjects() {
    return this.raw.prepare(`
      SELECT pr.*, (SELECT COUNT(*) FROM project_papers pp WHERE pp.project_id = pr.id) AS paper_count
      FROM projects pr ORDER BY pr.sort_order ASC, pr.created_at ASC, pr.rowid ASC
    `).all().map(row => ({ id: row.id, name: row.name, createdAt: row.created_at, sortOrder: row.sort_order, paperCount: row.paper_count }));
  }

  getProject(id) {
    const row = this.raw.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    return row ? { id: row.id, name: row.name, createdAt: row.created_at, sortOrder: row.sort_order } : null;
  }

  createProject(name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('项目名称不能为空');
    if (trimmed.length > 80) throw new Error('项目名称不能超过 80 个字符');
    const existing = this.raw.prepare('SELECT id FROM projects WHERE name = ?').get(trimmed);
    if (existing) throw new Error(`项目「${trimmed}」已存在`);
    const id = `prj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const max = this.raw.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM projects').get().m;
    this.raw.prepare('INSERT INTO projects (id, name, sort_order) VALUES (?, ?, ?)').run(id, trimmed, max + 1);
    return this.getProject(id);
  }

  renameProject(id, name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('项目名称不能为空');
    if (trimmed.length > 80) throw new Error('项目名称不能超过 80 个字符');
    const current = this.getProject(id);
    if (!current) throw new Error('项目不存在');
    const duplicate = this.raw.prepare('SELECT id FROM projects WHERE name = ? AND id <> ?').get(trimmed, id);
    if (duplicate) throw new Error(`项目「${trimmed}」已存在`);
    this.raw.prepare('UPDATE projects SET name = ? WHERE id = ?').run(trimmed, id);
    return this.getProject(id);
  }

  deleteProject(id) {
    const project = this.getProject(id);
    if (!project) throw new Error('项目不存在');
    const count = this.raw.prepare('SELECT COUNT(*) AS c FROM projects').get().c;
    if (count <= 1) throw new Error('至少需要保留一个项目');
    const paperIds = this.raw.prepare('SELECT paper_id FROM project_papers WHERE project_id = ?').all(id).map(row => row.paper_id);
    this.transaction(() => {
      this.raw.prepare('DELETE FROM projects WHERE id = ?').run(id);
      for (const paperId of paperIds) this.deleteOrphanPaper(paperId);
    });
    return { id, removedPapers: paperIds.length };
  }

  ensureDefaultProjects() {
    if (this.raw.prepare('SELECT COUNT(*) AS c FROM projects').get().c > 0) return;
    DEFAULT_PROJECT_NAMES.forEach((name, index) => {
      this.raw.prepare('INSERT INTO projects (id, name, sort_order) VALUES (?, ?, ?)').run(`prj_default_${index}`, name, index);
    });
  }

  /* ---------- papers ---------- */

  getPaperRow(id) {
    return this.raw.prepare('SELECT * FROM papers WHERE id = ?').get(id) || null;
  }

  findPaperBySha(sha256) {
    if (!sha256) return null;
    return this.raw.prepare('SELECT * FROM papers WHERE sha256 = ?').get(sha256) || null;
  }

  findPaperByPath(filePath) {
    return this.raw.prepare('SELECT * FROM papers WHERE file_path = ?').get(filePath) || null;
  }

  insertPaper(paper) {
    this.raw.prepare(`
      INSERT INTO papers (id, file_path, filename, sha256, size, mtime, title, title_zh, keywords)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      paper.id, paper.filePath, paper.filename, paper.sha256 || null,
      paper.size ?? null, paper.mtime ?? null,
      paper.title || paper.filename, paper.titleZh || '', JSON.stringify(toStringArray(paper.keywords, MAX_KEYWORDS))
    );
  }

  updatePaperMeta(id, meta) {
    const sets = [];
    const values = [];
    if (meta.title !== undefined) { sets.push('title = ?'); values.push(meta.title); }
    if (meta.titleZh !== undefined) { sets.push('title_zh = ?'); values.push(meta.titleZh); }
    if (meta.keywords !== undefined) { sets.push('keywords = ?'); values.push(JSON.stringify(toStringArray(meta.keywords, MAX_KEYWORDS))); }
    for (const key of ['title', 'titleZh', 'filename', 'filePath']) {
      if (meta[key] !== undefined && typeof meta[key] !== 'string') delete meta[key];
    }
    if (typeof meta.title === 'string' && meta.title.length > 500) meta.title = meta.title.slice(0, 500);
    if (typeof meta.titleZh === 'string' && meta.titleZh.length > 500) meta.titleZh = meta.titleZh.slice(0, 500);
    if (meta.filePath !== undefined) { sets.push('file_path = ?'); values.push(meta.filePath); }
    if (meta.filename !== undefined) { sets.push('filename = ?'); values.push(meta.filename); }
    if (meta.size !== undefined) { sets.push('size = ?'); values.push(meta.size); }
    if (meta.mtime !== undefined) { sets.push('mtime = ?'); values.push(meta.mtime); }
    if (!sets.length) return;
    values.push(id);
    this.raw.prepare(`UPDATE papers SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  touchPaperOpened(id) {
    this.raw.prepare("UPDATE papers SET last_opened_at = datetime('now') WHERE id = ?").run(id);
  }

  addPaperToProject(projectId, paperId) {
    this.raw.prepare('INSERT OR IGNORE INTO project_papers (project_id, paper_id) VALUES (?, ?)').run(projectId, paperId);
  }

  listProjectPaperIds(projectId) {
    return this.raw.prepare('SELECT paper_id FROM project_papers WHERE project_id = ?').all(projectId).map(row => row.paper_id);
  }

  isPaperInProject(projectId, paperId) {
    return Boolean(this.raw.prepare('SELECT 1 AS x FROM project_papers WHERE project_id = ? AND paper_id = ?').get(projectId, paperId));
  }

  removePaperFromProject(projectId, paperId) {
    this.transaction(() => {
      this.raw.prepare('DELETE FROM project_papers WHERE project_id = ? AND paper_id = ?').run(projectId, paperId);
      this.deleteOrphanPaper(paperId);
    });
  }

  deleteOrphanPaper(paperId) {
    const remaining = this.raw.prepare('SELECT COUNT(*) AS c FROM project_papers WHERE paper_id = ?').get(paperId).c;
    if (remaining > 0) return;
    this.raw.prepare('DELETE FROM annotations WHERE paper_id = ?').run(paperId);
    this.raw.prepare('DELETE FROM reading_progress WHERE paper_id = ?').run(paperId);
    this.raw.prepare('DELETE FROM notes WHERE paper_id = ?').run(paperId);
    this.raw.prepare('DELETE FROM analysis WHERE paper_id = ?').run(paperId);
    this.raw.prepare('DELETE FROM chat_messages WHERE paper_id = ?').run(paperId);
    this.raw.prepare('DELETE FROM papers WHERE id = ?').run(paperId);
  }

  listPapers(projectId) {
    const rows = this.raw.prepare(`
      SELECT p.id, p.file_path, p.filename, p.sha256, p.size, p.mtime, p.title, p.title_zh,
             p.keywords AS paper_keywords, p.added_at, p.last_opened_at, pp.added_at AS project_added_at,
             a.problem AS a_problem, a.model AS a_model, a.training AS a_training, a.innovation AS a_innovation,
             a.keywords AS a_keywords, a.evidence AS a_evidence, a.limitations AS a_limitations,
             a.status AS a_status, a.error AS a_error, a.generated_at AS a_generated_at,
             (SELECT COUNT(*) FROM annotations an WHERE an.paper_id = p.id) AS annotation_count,
             (SELECT page FROM reading_progress rp WHERE rp.paper_id = p.id) AS progress_page
      FROM papers p
      JOIN project_papers pp ON pp.paper_id = p.id AND pp.project_id = ?
      LEFT JOIN analysis a ON a.paper_id = p.id
      ORDER BY pp.rowid DESC
    `).all(projectId);
    return rows.map(row => ({
      id: row.id,
      projectId,
      filename: row.filename,
      path: row.file_path,
      sha256: row.sha256,
      title: row.title || row.filename,
      titleZh: row.title_zh || '',
      keywords: parseJson(row.paper_keywords, []),
      addedAt: row.project_added_at || row.added_at,
      lastOpenedAt: row.last_opened_at,
      annotationCount: row.annotation_count || 0,
      progressPage: row.progress_page || 1,
      analysis: {
        problem: row.a_problem || '',
        model: row.a_model || '',
        training: row.a_training || '',
        innovation: row.a_innovation || '',
        keywords: parseJson(row.a_keywords, []),
        evidence: parseJson(row.a_evidence, []),
        limitations: parseJson(row.a_limitations, []),
        status: normalizeStatus(row.a_status),
        error: row.a_error || '',
        generatedAt: row.a_generated_at || null,
      },
    }));
  }

  /* ---------- analysis ---------- */

  getAnalysis(paperId) {
    const row = this.raw.prepare('SELECT * FROM analysis WHERE paper_id = ?').get(paperId);
    if (!row) return null;
    return {
      paperId: row.paper_id,
      problem: row.problem || '',
      model: row.model || '',
      training: row.training || '',
      innovation: row.innovation || '',
      keywords: toStringArray(parseJson(row.keywords, []), MAX_KEYWORDS),
      evidence: parseJson(row.evidence, []),
      limitations: toStringArray(parseJson(row.limitations, []), 50),
      status: normalizeStatus(row.status),
      error: row.error || '',
      generatedAt: row.generated_at || null,
    };
  }

  saveAnalysis(a) {
    this.raw.prepare(`
      INSERT INTO analysis (paper_id, problem, model, training, innovation, keywords, evidence, limitations, status, error, generated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(paper_id) DO UPDATE SET
        problem = excluded.problem, model = excluded.model, training = excluded.training,
        innovation = excluded.innovation, keywords = excluded.keywords, evidence = excluded.evidence,
        limitations = excluded.limitations, status = excluded.status, error = excluded.error,
        generated_at = datetime('now')
    `).run(
      a.paperId,
      a.problem || '', a.model || '', a.training || '', a.innovation || '',
      JSON.stringify(a.keywords || []), JSON.stringify(a.evidence || []),
      JSON.stringify(a.limitations || []), a.status || 'heuristic-draft', a.error || ''
    );
  }

  /* ---------- annotations ---------- */

  saveAnnotation(a) {
    if (!a || !a.paperId) throw new Error('缺少论文 ID');
    if (!Number.isInteger(Number(a.page)) || Number(a.page) < 1) throw new Error('标注页码无效');
    if (!['highlight', 'underline'].includes(a.type)) throw new Error('不支持的标注类型');
    const rects = sanitizeRects(a.rects);
    const normalized = a.normalized ? 1 : 0;
    const color = /^#[0-9a-f]{6}$/i.test(String(a.color || '')) ? a.color : (a.type === 'highlight' ? '#ffe66d' : '#635bff');
    const result = this.raw.prepare(`
      INSERT INTO annotations (paper_id, page, type, quote, color, rects, normalized, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      a.paperId, Number(a.page), a.type, String(a.quote || '').slice(0, MAX_QUOTE_LENGTH),
      color, JSON.stringify(rects), normalized, String(a.note || '').slice(0, 2000)
    );
    return { id: Number(result.lastInsertRowid) };
  }

  getAnnotations(paperId) {
    return this.raw.prepare('SELECT * FROM annotations WHERE paper_id = ? ORDER BY page, id').all(paperId).map(row => ({
      id: row.id,
      paperId: row.paper_id,
      page: row.page,
      type: row.type,
      quote: row.quote,
      color: row.color,
      rects: parseJson(row.rects, []),
      normalized: Boolean(row.normalized),
      note: row.note || '',
      createdAt: row.created_at,
    }));
  }

  deleteAnnotation(id) {
    this.raw.prepare('DELETE FROM annotations WHERE id = ?').run(id);
    return true;
  }

  /* ---------- chat ---------- */

  listChatMessages(paperId, limit = 200) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
    const rows = this.raw.prepare('SELECT * FROM chat_messages WHERE paper_id = ? ORDER BY id DESC LIMIT ?').all(paperId, safeLimit);
    return rows.reverse().map(row => ({
      id: row.id,
      paperId: row.paper_id,
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
    }));
  }

  addChatMessage(message) {
    if (!message || !message.paperId) throw new Error('缺少论文 ID');
    const role = String(message.role || '');
    if (!CHAT_ROLES.includes(role)) throw new Error('聊天角色无效');
    const content = String(message.content ?? '').trim();
    if (!content) throw new Error('消息内容不能为空');
    const result = this.raw.prepare(`
      INSERT INTO chat_messages (paper_id, role, content) VALUES (?, ?, ?)
    `).run(message.paperId, role, content.slice(0, MAX_CHAT_LENGTH));
    const row = this.raw.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(result.lastInsertRowid));
    return { id: row.id, paperId: row.paper_id, role: row.role, content: row.content, createdAt: row.created_at };
  }

  clearChatMessages(paperId) {
    const result = this.raw.prepare('DELETE FROM chat_messages WHERE paper_id = ?').run(paperId);
    return Number(result.changes) || 0;
  }

  /* ---------- reading progress & notes ---------- */

  getProgress(paperId) {
    const row = this.raw.prepare('SELECT * FROM reading_progress WHERE paper_id = ?').get(paperId);
    return row ? { paperId: row.paper_id, page: row.page, zoom: row.zoom, updatedAt: row.updated_at } : { paperId, page: 1, zoom: 1.15, updatedAt: null };
  }

  saveProgress(paperId, page, zoom) {
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeZoom = Math.min(5, Math.max(0.3, Number(zoom) || 1.15));
    this.raw.prepare(`
      INSERT INTO reading_progress (paper_id, page, zoom, updated_at) VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(paper_id) DO UPDATE SET page = excluded.page, zoom = excluded.zoom, updated_at = datetime('now')
    `).run(paperId, safePage, safeZoom);
    return { paperId, page: safePage, zoom: safeZoom };
  }

  getNote(paperId) {
    const row = this.raw.prepare('SELECT content, updated_at FROM notes WHERE paper_id = ?').get(paperId);
    return row ? { content: row.content, updatedAt: row.updated_at } : { content: '', updatedAt: null };
  }

  saveNote(paperId, content) {
    this.raw.prepare(`
      INSERT INTO notes (paper_id, content, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(paper_id) DO UPDATE SET content = excluded.content, updated_at = datetime('now')
    `).run(paperId, String(content ?? '').slice(0, MAX_NOTE_LENGTH));
    return this.getNote(paperId);
  }
}

function openDatabase(file) {
  const { raw, driver } = openRawSqlite(file);
  const db = new Database(raw, driver, file);
  db.ensureDefaultProjects();
  return db;
}

module.exports = { openDatabase, Database, DEFAULT_PROJECT_NAMES };
