'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const REQUIRED_FILES = [
  'package.json',
  'src/main.js',
  'src/preload.js',
  'src/renderer.js',
  'src/index.html',
  'src/styles.css',
  'src/database.js',
  'src/agent_runner.js',
  'src/pdf_compat.js',
  'src/pdf_worker_entry.js',
  'skills/paper-analysis-agent/SKILL.md',
  'data/papers.json',
];

const REQUIRED_PDFJS_FILES = [
  'node_modules/pdfjs-dist/build/pdf.mjs',
  'node_modules/pdfjs-dist/build/pdf.worker.mjs',
];

function run() {
  const root = path.resolve(__dirname, '..');
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail: detail || '' });
  const exists = rel => fs.existsSync(path.join(root, rel));

  for (const file of REQUIRED_FILES) {
    check(file, exists(file), exists(file) ? '存在' : '缺失');
  }

  try {
    const papers = JSON.parse(fs.readFileSync(path.join(root, 'data/papers.json'), 'utf8'));
    check('papers.json 解析', Array.isArray(papers), Array.isArray(papers) ? `${papers.length} 条记录` : '应为数组');
  } catch (error) {
    check('papers.json 解析', false, error.message);
  }

  let sqliteDriver = '';
  try {
    const { DatabaseSync } = require('node:sqlite');
    const probe = new DatabaseSync(':memory:');
    probe.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t (name) VALUES (\'ok\')');
    const row = probe.prepare('SELECT name FROM t WHERE id = 1').get();
    probe.close();
    sqliteDriver = 'node:sqlite';
    check('SQLite 驱动', row && row.name === 'ok', '内置 node:sqlite 可用');
  } catch (nodeSqliteError) {
    try {
      const BetterSqlite3 = require('better-sqlite3');
      const probe = new BetterSqlite3(':memory:');
      probe.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t (name) VALUES (\'ok\')');
      const row = probe.prepare('SELECT name FROM t WHERE id = 1').get();
      probe.close();
      sqliteDriver = 'better-sqlite3';
      check('SQLite 驱动', row && row.name === 'ok', 'better-sqlite3 可用（node:sqlite 不可用）');
    } catch (betterError) {
      check('SQLite 驱动', false, `不可用：${nodeSqliteError.message}; ${betterError.message}`);
    }
  }

  check('pdf.js 本地资源', REQUIRED_PDFJS_FILES.every(exists), REQUIRED_PDFJS_FILES.every(exists) ? 'build/pdf.mjs 与 worker 已安装' : '缺少 pdfjs-dist，请运行 npm install');

  for (const dir of ['node_modules/pdfjs-dist/cmaps', 'node_modules/pdfjs-dist/standard_fonts']) {
    check(dir, exists(dir), exists(dir) ? '存在' : '缺失（部分 PDF 可能无法正确显示字体/编码）');
  }

  try {
    cp.execFileSync('pdftotext', ['-v'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
    check('pdftotext', true, '已安装');
  } catch {
    check('pdftotext', false, '未安装，自动分析无法提取 PDF 文本');
  }

  check('electron', exists('node_modules/electron'), exists('node_modules/electron') ? '已安装' : '请运行 npm install');

  try {
    require(path.join(root, 'src/database.js'));
    require(path.join(root, 'src/agent_runner.js'));
    check('主进程模块加载', true, 'database.js / agent_runner.js 可加载');
  } catch (error) {
    check('主进程模块加载', false, error.message);
  }

  const ok = checks.every(item => item.ok);
  return { ok, checkedAt: new Date().toISOString(), sqliteDriver, checks };
}

if (require.main === module) {
  const result = run();
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

module.exports = { run };
