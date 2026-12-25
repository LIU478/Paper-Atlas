'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const agent = require('../../src/agent_runner');

test('cleanSmallCaps 合并小型大写字母断词', () => {
  assert.equal(agent.cleanSmallCaps('I MPORTANCE of R EINFORCEMENT'), 'IMPORTANCE of REINFORCEMENT');
  assert.equal(agent.cleanSmallCaps('  a   b  '), 'a b');
  assert.equal(agent.cleanSmallCaps(null), '');
});

test('stripAuthorsFromTitle 剥离作者列表', () => {
  const title = agent.stripAuthorsFromTitle('Hybrid Position/Force Control of Manipulators M. H. Raibert,1 J. J. Craig');
  assert.ok(!title.includes('Raibert'));
  assert.ok(title.startsWith('Hybrid Position/Force Control'));
});

test('heuristic 从文本提取标题、摘要、关键词与证据', () => {
  const text = [
    'Dexterous In-Hand Manipulation with Reinforcement Learning',
    'Alice Zhang, Bob Li',
    'Abstract—We study dexterous in-hand manipulation using reinforcement learning and tactile sensing in simulation. Robot grasping results show 92% success.',
    '1 Introduction',
    'Rest of the paper.',
  ].join('\n\f');
  const result = agent.heuristic('/tmp/paper.pdf', text);
  assert.match(result.title, /Dexterous In-Hand Manipulation/);
  assert.equal(result.status, 'heuristic-draft');
  assert.ok(result.keywords.includes('强化学习'));
  assert.ok(result.keywords.includes('灵巧手'));
  assert.ok(result.keywords.includes('触觉感知'));
  assert.ok(result.evidence.length === 1);
  assert.ok(result.problem.includes('dexterous'));
});

test('heuristic 对空文本给出兜底结果', () => {
  const result = agent.heuristic('/tmp/Empty Paper.pdf', '');
  assert.equal(result.title, 'Empty Paper');
  assert.equal(result.status, 'heuristic-draft');
  assert.ok(Array.isArray(result.limitations));
});

test('extractText 对不存在的文件返回错误而不是抛异常', async () => {
  const result = await agent.extractText('/tmp/definitely-missing-file-12345.pdf');
  assert.equal(result.ok, false);
  assert.equal(result.text, '');
  assert.ok(result.error);
});

test('extractText 从仓库附带示例 PDF 提取文本', async () => {
  const file = path.resolve(__dirname, '..', '..', 'data', 'sample.pdf');
  assert.ok(fs.existsSync(file), 'data/sample.pdf 应存在');
  const result = await agent.extractText(file);
  assert.equal(result.ok, true);
  assert.ok(result.text.includes('Paper Atlas Sample Paper'));
});

test('analyze 无 API Key 时返回本地草稿而非抛错', async () => {
  const oldKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-agent-test-'));
  const file = path.join(dir, 'sample.pdf');
  // 生成一个极小的合法 PDF
  const pdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 88 >> stream
BT /F1 18 Tf 72 700 Td (Reinforcement Learning for Dexterous Manipulation) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R >>
%%EOF`;
  fs.writeFileSync(file, pdf);
  try {
    const result = await agent.analyze(file);
    assert.ok(['heuristic-draft', 'error'].includes(result.status));
    if (result.status === 'heuristic-draft') {
      assert.match(result.title, /Reinforcement Learning/);
    }
  } finally {
    if (oldKey !== undefined) process.env.OPENAI_API_KEY = oldKey;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('requestChat 未配置 key 时抛错', async () => {
  const oldKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.equal(typeof agent.translateWithApi, 'function');
    await assert.rejects(() => agent.translateWithApi('hello'), /API Key/);
  } finally {
    if (oldKey !== undefined) process.env.OPENAI_API_KEY = oldKey;
  }
});

test('schema 结构完整', () => {
  assert.equal(agent.schema.type, 'object');
  assert.ok(agent.schema.required.includes('problem'));
  assert.ok(agent.schema.required.includes('evidence'));
  assert.ok(Array.isArray(agent.ANALYSIS_STATUSES));
});

test('buildPaperChatMessages 组装论文上下文、历史与问题', () => {
  const messages = agent.buildPaperChatMessages({
    question: '这篇论文的核心方法是什么？',
    history: [
      { role: 'user', content: '先介绍一下背景' },
      { role: 'assistant', content: '这是背景回答' },
      { role: 'system', content: '应被忽略' },
      { role: 'assistant', content: '' },
    ],
    context: {
      title: 'Dexterous In-Hand Manipulation',
      titleZh: '手内灵巧操作',
      filename: 'paper.pdf',
      analysis: {
        problem: '解决手内滑动操作中的接触估计问题',
        model: '递归最小二乘估计器',
        training: '真实世界评估',
        innovation: '在线接触参数估计',
        keywords: ['强化学习', '灵巧手'],
        evidence: [{ section: 'Method', page: '3', quote: 'RLS estimator', claim_type: 'paper' }],
        limitations: ['假设刚体接触'],
      },
      note: '我的阅读笔记：关注 Algorithm 1',
      annotations: [{ page: 4, type: 'highlight', quote: 'stick-slip event detection' }],
      paperText: 'Full paper text about sliding manipulation and RLS.',
    },
  });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /论文精读助手/);
  assert.match(messages[0].content, /Dexterous In-Hand Manipulation/);
  assert.match(messages[0].content, /递归最小二乘估计器/);
  assert.match(messages[0].content, /我的阅读笔记/);
  assert.match(messages[0].content, /stick-slip event detection/);
  assert.match(messages[0].content, /Full paper text/);
  assert.equal(messages[1].role, 'user');
  assert.equal(messages[1].content, '先介绍一下背景');
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[messages.length - 1].role, 'user');
  assert.equal(messages[messages.length - 1].content, '这篇论文的核心方法是什么？');
  assert.equal(messages.some(m => m.role === 'system' && m.content === '应被忽略'), false);
});

test('buildPaperChatMessages 截断过长全文与历史', () => {
  const longHistory = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `消息 ${i}` }));
  const messages = agent.buildPaperChatMessages({
    question: '最后的问题',
    history: longHistory,
    context: { title: 'T', paperText: 'x'.repeat(100000), analysis: {}, annotations: [], note: '' },
  });
  const system = messages[0].content;
  assert.ok(system.length < 80000, `system too long: ${system.length}`);
  assert.ok(system.includes('已截断'));
  assert.ok(messages.length <= 22);
  assert.equal(messages[messages.length - 1].content, '最后的问题');
});

test('buildPaperChatMessages 空问题抛出校验错误', () => {
  assert.throws(() => agent.buildPaperChatMessages({ question: '   ', context: {} }), /不能为空/);
});

test('chatWithPaper 未配置 API Key 时抛错', async () => {
  const oldKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    await assert.rejects(() => agent.chatWithPaper({ question: 'hi', context: {} }), /API Key/);
  } finally {
    if (oldKey !== undefined) process.env.OPENAI_API_KEY = oldKey;
  }
});

test('chatWithPaper 调用兼容接口并携带上下文与历史', async () => {
  const http = require('node:http');
  let captured = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      captured = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '  这是回答。  ' } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const old = {
    key: process.env.OPENAI_API_KEY,
    base: process.env.OPENAI_BASE_URL,
    model: process.env.OPENAI_MODEL,
  };
  process.env.OPENAI_API_KEY = 'test-key-123456';
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.OPENAI_MODEL = 'mock-model';
  try {
    const reply = await agent.chatWithPaper({
      question: '核心方法？',
      history: [{ role: 'user', content: '上一问' }, { role: 'assistant', content: '上一答' }],
      context: { title: 'Test Paper', paperText: 'Grounding text', analysis: { problem: 'P' }, annotations: [], note: 'N' },
    });
    assert.equal(reply, '这是回答。');
    assert.equal(captured.url, '/v1/chat/completions');
    assert.equal(captured.auth, 'Bearer test-key-123456');
    assert.equal(captured.body.model, 'mock-model');
    const contents = captured.body.messages.map(m => m.content).join('\n');
    assert.match(contents, /Test Paper/);
    assert.match(contents, /Grounding text/);
    assert.match(contents, /上一问/);
    assert.match(contents, /上一答/);
    assert.equal(captured.body.messages[captured.body.messages.length - 1].content, '核心方法？');
  } finally {
    server.close();
    for (const [k, v] of [['OPENAI_API_KEY', old.key], ['OPENAI_BASE_URL', old.base], ['OPENAI_MODEL', old.model]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
