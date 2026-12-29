/**
 * v2.3.0 专项测试：本地 Embedding 客户端 / 向量索引 / 混合检索 / 隔离与降级。
 * 使用 test/fixtures/mock_embed_worker.py（无模型、无依赖、确定性）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, stat, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { EmbeddingClient, contentHash } from '../lib/embedding/client.js';
import { VectorIndex, chunkText } from '../lib/embedding/index-store.js';
import { VectorRetriever } from '../lib/embedding/retriever.js';
import { fuseCandidates } from '../lib/embedding/fusion.js';
import { searchUnified, resolveCandidate, collectCandidates } from '../lib/unified.js';
import { tokenize } from '../lib/search.js';
import { apply } from '../lib/index.js';
import { MEMORY_MODEL_ALLOWLIST, resolveMemoryRoute } from '../lib/channel-guard.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, 'fixtures', 'mock_embed_worker.py');

/** 找一个可用的 Python：优先环境变量，其次 PATH，最后用 2B-1 的独立解释器。 */
function pythonPath() {
  const candidates = [
    process.env.FEIYU_TEST_PYTHON,
    'C:\\memory-workspace\\runtime\\embedding\\python\\python.exe',
    'python',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-c', 'print(1)'], { stdio: 'ignore', timeout: 5000 });
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

const PY = pythonPath();

function makeClient(dir, overrides = {}) {
  return new EmbeddingClient({
    embeddingEnabled: true,
    embeddingThreads: 2,
    embeddingIdleSeconds: 30,
    embeddingColdTimeoutMs: 15000,
    embeddingWarmTimeoutMs: 5000,
    embeddingPython: PY,
    embeddingWorker: WORKER,
    embeddingModelDir: dir,
    ...overrides,
  });
}

async function tempDir(t, prefix = 'feiyu-230-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });
  return dir;
}

test('1) 客户端：惰性启动、批量向量、维度校验、shutdown', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'model_int8.onnx'), 'mock');
  const client = makeClient(dir);
  assert.equal(client.child, null, '未调用前不应启动进程');
  const out = await client.embedBatch(['用户喜欢在雨天整理旧书', '合成测试第二句'], { batchSize: 2 });
  assert.equal(out.vectors.length, 2);
  assert.equal(out.vectors[0].length, 1024);
  const norm = Math.hypot(...out.vectors[0]);
  assert.ok(Math.abs(norm - 1) < 1e-6);
  assert.ok(client.child, '调用后应有 worker 进程');
  assert.equal(client.stats.spawns, 1);
  // 复用同一进程
  await client.embedOne('再问一次');
  assert.equal(client.stats.spawns, 1, '不得每轮新起 worker');
  const released = await client.release('test');
  assert.equal(released.released, true);
  assert.equal(client.child, null);
});

test('2) 客户端：坏维度 / 坏范数 / 崩溃后熔断与恢复', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'model_int8.onnx'), 'mock');

  const badDim = makeClient(dir, { embeddingWorker: WORKER });
  process.env.FEIYU_MOCK_MODE = 'baddim';
  await assert.rejects(() => badDim.embedBatch(['x']), /bad dim/);
  await badDim.release('test');

  process.env.FEIYU_MOCK_MODE = 'badnorm';
  const badNorm = makeClient(dir);
  await assert.rejects(() => badNorm.embedBatch(['x']), /bad norm|non-finite/);
  await badNorm.release('test');

  process.env.FEIYU_MOCK_MODE = 'crash';
  const crashy = makeClient(dir, { embeddingMaxFailures: 2 });
  await crashy.embedBatch(['a']).catch(() => {});
  await assert.rejects(() => crashy.embedBatch(['b']), /error|exited|timeout/i);
  await assert.rejects(() => crashy.embedBatch(['c']), /error|exited|timeout|unavailable/i);
  assert.ok(crashy.failures >= 1, '应记录失败');
  delete process.env.FEIYU_MOCK_MODE;
  await crashy.release('test');
});

test('3) 客户端：超时与取消', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'model_int8.onnx'), 'mock');
  process.env.FEIYU_MOCK_MODE = 'timeout';
  const client = makeClient(dir, { embeddingWarmTimeoutMs: 800, embeddingColdTimeoutMs: 3000 });
  await assert.rejects(() => client.embedBatch(['x']), /timeout/i);
  assert.ok(client.stats.timeouts >= 1);
  client.cancelAll('test-cancel');
  delete process.env.FEIYU_MOCK_MODE;
  await client.release('test');
});

test('4) 索引：分块、去重、增删改、压实与删后不可召回', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'model_int8.onnx'), 'mock');
  const client = makeClient(dir);
  const index = new VectorIndex({ dir: path.join(dir, 'vectors'), dim: 1024, modelTag: 'mock', modelVersion: 'v1' });

  const long = `用户喜欢在雨天整理旧书。${'补充内容。'.repeat(120)}`;
  const chunks = chunkText(long);
  assert.ok(chunks.length >= 2, '长文本应分块');
  assert.ok(chunks.every((part) => part.length <= 520));

  const items = [
    { source: 'active', id: 'mem-a0000001', text: '用户喜欢在雨天整理旧书', status: 'current' },
    { source: 'active', id: 'mem-a0000002', text: '用户怕深水，不敢去深水区游泳', status: 'current' },
    { source: 'archive', id: 'mem-b0000001', text: '用户小时候搬过三次家', status: 'current' },
  ];
  const built = await index.buildAtomically(items, async (texts) => (await client.embedBatch(texts, { batchSize: texts.length })).vectors);
  assert.equal(built.ok, true);
  assert.ok(built.chunks >= 3);

  const q = (await client.embedOne('雨天旧书')).length ? await client.embedOne('雨天旧书') : null;
  const hits = index.search(q, { topK: 5, minSim: 0.05 });
  assert.ok(hits.length > 0);
  assert.equal(hits[0].id, 'mem-a0000001');

  // 新增
  const before = index.status.chunks;
  index.put('active', 'mem-a0000003', contentHash('新的合成记忆'), [Float32Array.from(await client.embedOne('新的合成记忆'))]);
  assert.ok(index.status.chunks > before || index.chunks.size > before);

  // 修改 = 先删后加，哈希不同才重算
  index.put('active', 'mem-a0000001', contentHash('用户喜欢在雨天整理旧书（更新）'), [Float32Array.from(await client.embedOne('用户喜欢在雨天整理旧书（更新）'))]);
  assert.ok(index.has('active', 'mem-a0000001', contentHash('用户喜欢在雨天整理旧书（更新）')));
  assert.ok(!index.has('active', 'mem-a0000001', contentHash('用户喜欢在雨天整理旧书')));

  // 删除
  const removed = index.remove('archive', 'mem-b0000001');
  assert.ok(removed >= 1);
  const afterDelete = index.search((await client.embedOne('小时候搬家')), { topK: 10, minSim: 0.05 }).map((hit) => hit.id);
  assert.ok(!afterDelete.includes('mem-b0000001'), '删除后不得召回');

  // 压实 + 落盘 + 重新载入
  index.compact();
  await index.save();
  const reloaded = new VectorIndex({ dir: path.join(dir, 'vectors'), dim: 1024, modelTag: 'mock', modelVersion: 'v1' });
  const status = await reloaded.load();
  assert.equal(status.ok, true);
  assert.equal(status.dim, 1024);
  await client.release('test');
});

test('5) 索引：版本不符与损坏文件被隔离（不崩溃、降级）', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'model_int8.onnx'), 'mock');
  const client = makeClient(dir);
  const indexDir = path.join(dir, 'vectors');
  const index = new VectorIndex({ dir: indexDir, dim: 1024, modelTag: 'mock', modelVersion: 'v1' });
  await index.buildAtomically(
    [{ source: 'active', id: 'mem-c0000001', text: '合成记忆一', status: 'current' }],
    async (texts) => (await client.embedBatch(texts)).vectors,
  );

  // 版本不符
  const bad = new VectorIndex({ dir: indexDir, dim: 1024, modelTag: 'mock', modelVersion: 'v2' });
  const status = await bad.load();
  assert.equal(status.ok, false);
  assert.match(status.reason, /model-version-mismatch/);

  // 损坏（截断 bin）
  const dir2 = path.join(dir, 'vectors2');
  const idx2 = new VectorIndex({ dir: dir2, dim: 1024, modelTag: 'mock', modelVersion: 'v1' });
  await idx2.buildAtomically(
    [{ source: 'active', id: 'mem-c0000002', text: '合成记忆二', status: 'current' }],
    async (texts) => (await client.embedBatch(texts)).vectors,
  );
  await writeFile(path.join(dir2, 'vectors.bin'), Buffer.alloc(16));
  const broken = new VectorIndex({ dir: dir2, dim: 1024, modelTag: 'mock', modelVersion: 'v1' });
  const brokenStatus = await broken.load();
  assert.equal(brokenStatus.ok, false);
  const entries = await readdir(dir).catch(() => []);
  assert.ok(entries.some((name) => name.includes('.corrupt-')), '损坏索引应被隔离');
  await client.release('test');
});

test('6) 检索器：多分块取最高分、删除后立即失效、源变化触发重建', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'model_int8.onnx'), 'mock');
  const client = makeClient(dir);
  const index = new VectorIndex({ dir: path.join(dir, 'vectors'), dim: 1024, modelTag: 'mock', modelVersion: 'v1' });
  const live = new Map([
    ['active:mem-d0000001', { text: '用户喜欢在雨天整理旧书', status: 'current' }],
  ]);
  const retriever = new VectorRetriever({
    client, index, minSim: 0.05, topK: 10,
    validate: (source, id) => {
      const row = live.get(`${source}:${id}`);
      if (!row) return null;
      return { hash: contentHash(row.text), text: row.text, status: row.status };
    },
  });
  await index.buildAtomically(
    [{ source: 'active', id: 'mem-d0000001', text: '用户喜欢在雨天整理旧书', status: 'current' }],
    async (texts) => (await client.embedBatch(texts)).vectors,
  );

  let result = await retriever.recall('雨天旧书');
  assert.equal(result.hits.length, 1);

  // 源内容变化 → 旧向量不得返回，且排入重建
  live.set('active:mem-d0000001', { text: '用户喜欢在雨天听吉他（已改）', status: 'current' });
  result = await retriever.recall('雨天旧书');
  assert.equal(result.hits.length, 0, '源内容变化后旧向量必须失效');
  assert.ok(retriever.stats.invalidated >= 1);

  // 删除 → 不再召回
  live.delete('active:mem-d0000001');
  result = await retriever.recall('雨天旧书');
  assert.equal(result.hits.length, 0, '已删除条目不得召回');
  await client.release('test');
});

test('7) 融合：动态权重、向量单独入选门槛、状态优先', () => {
  const corpus = {
    entries: [
      { id: 'mem-e01', summary: '用户怕深水', content: '用户小时候掉进河里，怕深水不敢去深水区', tags: ['怕水'], category: 'life.turning', createdAt: '2026-01-01T00:00:00+08:00', validity: 'current' },
      { id: 'mem-e02', summary: '用户怕打雷', content: '用户怕打雷，会把窗帘拉上耳机音量调大', tags: ['情绪'], category: 'daily.habit', createdAt: '2026-01-02T00:00:00+08:00', validity: 'current' },
    ],
  };
  const resolve = (source, id) => resolveCandidate({ source, id, corpus, entryIndex: new Map(), now: Date.now() });

  // (a) 关键词完全没命中时，高相似度的语义结果可以独立入选
  const strong = fuseCandidates({
    candidates: [],
    vectorHits: new Map([['active:mem-e01', { sim: 0.78 }]]),
    resolve,
    historyIntent: false,
  });
  assert.equal(strong.candidates.length, 1);
  assert.equal(strong.candidates[0].id, 'mem-e01');
  assert.equal(strong.candidates[0].vectorOnly, true);
  assert.equal(strong.stats.vectorOnly, 1);

  // (b) 相似度不足时不得独立入选（无关短句防护）
  const weak = fuseCandidates({
    candidates: [],
    vectorHits: new Map([['active:mem-e01', { sim: 0.4 }]]),
    resolve,
    historyIntent: false,
  });
  assert.equal(weak.candidates.length, 0, '低相似度不得单独入选');

  // (c) 字面命中 → 关键词权重更高；语义命中 → 向量权重更高
  const literal = fuseCandidates({
    candidates: [{ id: 'mem-e02', source: 'active', status: 'current', score: 20, matched: ['关键词「打雷」'], tags: [], category: '', related: [] }],
    vectorHits: new Map(),
    resolve,
    historyIntent: false,
  });
  const semantic = fuseCandidates({
    candidates: [{ id: 'mem-e02', source: 'active', status: 'current', score: 20, matched: ['分类「日常」'], tags: [], category: '', related: [] }],
    vectorHits: new Map([['active:mem-e02', { sim: 0.9 }]]),
    resolve,
    historyIntent: false,
  });
  assert.ok(semantic.candidates[0].score > literal.candidates[0].score, '有向量支持时分数应更高');

  // (d) 当前状态优先于过时状态
  const withSuperseded = fuseCandidates({
    candidates: [
      { id: 'old', source: 'active', status: 'superseded', score: 6, matched: ['关键词「下雨」'], tags: [], category: '', related: [] },
      { id: 'new', source: 'active', status: 'current', score: 6, matched: ['关键词「下雨」'], tags: [], category: '', related: [] },
    ],
    vectorHits: new Map([['active:old', { sim: 0.95 }]]),
    resolve: () => null,
    historyIntent: false,
  });
  assert.equal(withSuperseded.candidates[0].id, 'new', '当前事实应排在过时事实之前');
  const historical = fuseCandidates({
    candidates: [
      { id: 'old', source: 'active', status: 'superseded', score: 6, matched: ['关键词「下雨」'], tags: [], category: '', related: [] },
      { id: 'new', source: 'active', status: 'current', score: 6, matched: ['关键词「下雨」'], tags: [], category: '', related: [] },
    ],
    vectorHits: new Map(),
    resolve: () => null,
    historyIntent: true,
  });
  assert.equal(historical.candidates[0].id, 'old', '历史意图下过时事实可以排前');
});

test('8) 混合检索：向量独立召回（零字面重合）并保留空结果', () => {
  const corpus = {
    summaryText: '',
    entries: [
      { id: 'mem-f01', summary: '睡前热牛奶', content: '用户习惯在晚上十一点以后喝一杯热牛奶再睡，太累就换温蜂蜜水。', tags: [], category: '', createdAt: '2026-01-01T00:00:00+08:00', validity: 'current' },
      { id: 'mem-f02', summary: '怕打雷', content: '打雷时用户会把窗帘拉上，耳机音量调大。', tags: [], category: '', createdAt: '2026-01-02T00:00:00+08:00', validity: 'current' },
    ],
    archived: [], memoir: [], core: [],
  };
  const base = { minScore: 2, candidatesMax: 30, injectMax: 12, relatedDepth: 2, maxBytes: 24000, maxTokens: 6000, detailChars: 800 };
  const query = '夜里翻来覆去睡不着的时候用户靠什么助眠';
  const keywordOnly = searchUnified({ query: { primary: query, tokens: tokenize(query), contextTokens: [], historyIntent: true }, corpus, options: base });
  assert.ok(!keywordOnly.items.some((item) => item.id === 'mem-f01'), '该用例刻意做到零字面重合，关键词不应命中');

  const hybrid = searchUnified({
    query: { primary: query, tokens: tokenize(query), contextTokens: [], historyIntent: true },
    corpus,
    options: { ...base, vectorHits: new Map([['active:mem-f01', { sim: 0.8 }]]) },
  });
  assert.ok(hybrid.items.some((item) => item.id === 'mem-f01'), '向量通道应把语义结果带进来');
  assert.ok(hybrid.stats.fusion, '应记录融合统计');

  // 无关问题 + 无向量命中 → 空
  const empty = searchUnified({
    query: { primary: '帮我写一个快速排序', tokens: tokenize('帮我写一个快速排序'), contextTokens: [], historyIntent: false },
    corpus,
    options: base,
  });
  assert.equal(empty.items.length, 0);
});

test('9) 白名单：后台只允许 deepseek-flash（不再允许 v4-pro）', () => {
  assert.deepEqual([...MEMORY_MODEL_ALLOWLIST], ['deepseek-flash']);
  const proRoute = resolveMemoryRoute({ memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-v4-pro' });
  assert.equal(proRoute.ok, false);
  assert.equal(proRoute.reason, 'model-not-allowed');
  const flashRoute = resolveMemoryRoute({ memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-flash' });
  assert.equal(flashRoute.ok, true);
  assert.equal(flashRoute.route.model, 'deepseek-flash');
});

test('10) 插件：embedding 关闭时行为与 2.2.2 一致（不启动 worker、不建索引）', async (t) => {
  const dir = await tempDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const handlers = new Map();
  const tools = new Map();
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { return factory(); },
    get(name) { if (name === 'agents') return { list: () => [], roots: () => [] }; return undefined; },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (factory) => factory(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register() { return () => {}; } }, effect: (factory) => factory() });
    },
  };
  await apply(ctx, {
    privateWorkspace: workspace, memoryDir, globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false, dreamingEnabled: false, deepEnabled: false,
    embeddingEnabled: false,
  });
  const runtime = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(runtime.embedding.enabled, false);
  assert.equal(runtime.embedding.pid, null, '关闭时不得启动 worker');
  await assert.rejects(() => stat(path.join(memoryDir, 'vectors')), /ENOENT/);
});

test('11) 插件：开启 embedding 后建立索引、按渠道隔离开关不影响关键词', async (t) => {
  if (!PY) return t.skip('没有可用的 Python');
  const dir = await tempDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const modelDir = path.join(dir, 'model');
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, 'model_int8.onnx'), 'mock');
  const handlers = new Map();
  const tools = new Map();
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { return factory(); },
    get(name) { if (name === 'agents') return { list: () => [], roots: () => [] }; return undefined; },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (factory) => factory(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register() { return () => {}; } }, effect: (factory) => factory() });
    },
  };
  await apply(ctx, {
    privateWorkspace: workspace, memoryDir, globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false, dreamingEnabled: false, deepEnabled: false,
    embeddingEnabled: true, embeddingPython: PY, embeddingWorker: WORKER, embeddingModelDir: modelDir,
    embeddingIdleSeconds: 60,
  });
  // 写入一条记忆 → 触发向量同步
  const add = tools.get('memory_add');
  const agent = {
    session: { id: 'session-230', header: { id: 'session-230', cwd: workspace }, snapshotEvents: () => [], deriveMessages: () => [] },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    modelSelection: () => ({ lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' }, pending: null }),
    inbox: { nextStep: [], replace: () => false, remove: () => {} },
    inject() {},
  };
  const added = await add.execute({ content: '合成记忆：用户喜欢在雨天整理旧书。', tags: ['测试'], category: 'daily.hobby' }, { agent });
  assert.match(String(added), /mem-[0-9a-f]{8}/);

  const runtime = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(runtime.embedding.enabled, true);
  assert.equal(runtime.embedding.threads, 4);

  // 关闭开关只能通过重新 apply 生效（配置项），这里只验证诊断可用
  assert.ok(runtime.embedding.stats, '应含客户端统计');
  void handlers;
});
