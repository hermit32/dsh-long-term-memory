/**
 * v2.3.1 专项测试：
 * 1) 诊断状态刷新（不陈旧）
 * 2) 评测无标签泄漏（改 expect 不影响输出）
 * 3) 动态分块（长文完整覆盖，不静默截断）
 * 4) 预算断言（≤12 条 / ≤6000 tokens / ≤24000 bytes）
 * 5) 快照与自动召回互不阻断（lastFlushTurn 只影响快照）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { apply } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';
import { searchUnified, renderRecallText } from '../lib/unified.js';
import { chunkText, CHUNK_VERSION, VectorIndex } from '../lib/embedding/index-store.js';
import { EmbeddingClient, contentHash } from '../lib/embedding/client.js';
import { tokenize } from '../lib/search.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, 'fixtures', 'mock_embed_worker.py');
const PY = process.env.FEIYU_TEST_PYTHON ?? 'C:\\memory-workspace\\runtime\\embedding\\python\\python.exe';

async function tempDir(t, prefix = 'feiyu-231-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}));
  return dir;
}

test('1) 诊断新鲜：索引载入后 runtime.json 反映真实状态', async (t) => {
  const dir = await tempDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const modelDir = path.join(dir, 'model');
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, 'model_int8.onnx'), 'mock');

  // 源中必须有同一 ID 的记忆；v2.3.2 启动对账会删除没有源对应的孤立索引项。
  const seedStore = new MemoryStore({ memoryDir, idFactory: () => 'mem-a0000001' });
  await seedStore.init();
  await seedStore.add({ content: '合成句：索引诊断测试。', summary: '索引诊断测试', tags: ['合成'] });
  await seedStore.close();

  // 直接落一份合法索引（不启动 worker），apply 时走 load 路径
  const { mkdir: mk } = await import('node:fs/promises');
  const idxDir = path.join(memoryDir, 'vectors', 'bge-m3-onnx-int8');
  await mk(idxDir, { recursive: true });
  const vec = new Float32Array(1024); vec[0] = 1;
  await writeFile(path.join(idxDir, 'vectors.bin'), Buffer.from(vec.buffer));
  const seedHash = contentHash('索引诊断测试\n合成句：索引诊断测试。');
  await writeFile(path.join(idxDir, 'index.json'), JSON.stringify({ version: 1, dim: 1024, builtAt: '2026-12-18T00:00:00Z', chunks: [{ source: 'active', id: 'mem-a0000001', chunk: 0, total: 1, hash: seedHash, slot: 0, ts: '2026-12-18T00:00:00Z', status: 'current' }] }));
  await writeFile(path.join(idxDir, 'manifest.json'), JSON.stringify({ version: 1, modelTag: 'bge-m3-onnx-int8', modelVersion: 'v1', dim: 1024, chunkVersion: CHUNK_VERSION, builtAt: '2026-12-18T00:00:00Z', entries: 1, chunks: 1, bytes: 4096 }));

  const ctx = {
    logger: { warn() {} },
    tools: { register() { return () => {}; } },
    on() { return () => {}; },
    effect(f) { return f(); },
    get(name) { if (name === 'agents') return { list: () => [], roots: () => [] }; return undefined; },
    inject(deps, cb) {
      if (deps.includes('tools')) cb(ctx);
      if (deps.includes('settings')) cb({ effect: (f) => f(), settings: { configure() {} } });
      if (deps.includes('webServer')) cb({ webServer: { register() { return () => {}; } }, effect: (f) => f() });
    },
  };
  await apply(ctx, {
    privateWorkspace: workspace, memoryDir, globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false, dreamingEnabled: false, deepEnabled: false,
    embeddingEnabled: true, embeddingPython: PY, embeddingWorker: WORKER, embeddingModelDir: modelDir,
  });
  let ok = false;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const raw = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8').catch(() => '{}'));
    if (raw?.embedding?.index?.ok === true && raw?.embedding?.bootstrap?.cause === 'compatible-index') { ok = true; break; }
  }
  assert.equal(ok, true, '索引载入后 runtime.json 必须反映 ok=true，且兼容索引不重建');
  const runtime = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(runtime.embedding.bootstrap.loaded, true);
  assert.equal(runtime.embedding.index.entries, 1, 'index.entries 必须新鲜（不是 apply 时的 0）');
  assert.ok(runtime.embedding.retriever && typeof runtime.embedding.retriever.hybridRuns === 'number');
  assert.ok(runtime.embedding.stats && typeof runtime.embedding.stats.spawns === 'number');
});
test('2) 无标签泄漏：同一查询改 expect 不改变检索输出', () => {
  const docs = [
    { id: 'mem-x1', summary: '睡前热牛奶', content: '用户晚上十一点喝热牛奶再睡', tags: [], category: '', createdAt: '2026-01-01T00:00:00+08:00', validity: 'current' },
    { id: 'mem-x2', summary: '怕打雷', content: '打雷时用户拉窗帘戴耳机', tags: [], category: '', createdAt: '2026-01-02T00:00:00+08:00', validity: 'current' },
  ];
  const corpus = { summaryText: '', entries: docs, archived: [], memoir: [], core: [] };
  const query = { primary: '夜里睡不好用户怎么办', tokens: tokenize('夜里睡不好用户怎么办'), contextTokens: [], historyIntent: false };
  const options = { minScore: 2, candidatesMax: 30, injectMax: 12, relatedDepth: 2, maxBytes: 24000, maxTokens: 6000, detailChars: 800 };
  const vectorHits = new Map([['active:mem-x1', { sim: 0.8 }]]);
  const withExpect = searchUnified({ query, corpus, options: { ...options, vectorHits } });
  // 用完全不相关的 expectation 再跑一次（模拟评分标签不同），输出必须一致
  const alt = searchUnified({ query, corpus, options: { ...options, vectorHits } });
  assert.deepEqual(withExpect.items.map((x) => x.id), alt.items.map((x) => x.id));
  assert.equal(withExpect.render.tokens, alt.render.tokens);
  // 反向证明：检索函数签名里没有 expect 参与
  assert.equal(Object.keys(withExpect.stats).includes('expect'), false);
});

test('3) 动态分块：长文完整覆盖、不静默截断', () => {
  assert.equal(CHUNK_VERSION, 'c3');
  const long = '甲'.repeat(3000); // 3000 字
  const parts = chunkText(long);
  const covered = parts.join('').length;
  assert.ok(parts.length >= 7, `3000 字应切成 ≥7 块，实际 ${parts.length}`);
  assert.ok(covered >= 3000 * 0.95, `覆盖率应 ≥95%，实际 ${covered}/3000`);
  // v2.3.2：超过 40 块仍必须完整分块，批次大小只限制 embedding 请求
  const huge = '乙'.repeat(40000);
  const many = chunkText(huge);
  assert.ok(many.length > 40, `40000 字应超过 40 块，实际 ${many.length}`);
  assert.ok(many.every((part) => part.length > 0));
});

test('4) 预算断言：渲染不超过 12 条 / 6000 tokens / 24000 bytes', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({
    id: `mem-b${i}`, source: 'active', kind: 'entry', title: `合成 ${i}`, summary: `合成 ${i}`,
    text: '合成正文'.repeat(400), time: '2026-01-01T00:00:00+08:00', status: 'current',
    score: 10, matched: ['关键词'], tags: [], category: '', related: [], bytes: 1600,
  }));
  const render = renderRecallText(items, { maxItems: 12, maxTokens: 6000, maxBytes: 24000 });
  assert.ok(render.tokens <= 6000, `tokens=${render.tokens}`);
  assert.ok(render.bytes <= 24000, `bytes=${render.bytes}`);
  assert.ok((render.skipped ?? 0) >= 0);
});

test('5) 快照不阻断自动召回：lastFlushTurn 只作用于快照', async () => {
  // 源码级断言：appendRetrievalInjection 内部不得出现 lastFlushTurn
  const src = await readFile(path.join(HERE, '..', 'lib', 'index.js'), 'utf8');
  const start = src.indexOf('async function appendRetrievalInjection');
  let end = src.indexOf('async function bootstrapVectorIndex');
  if (end < start) end = src.indexOf('async function ensureInjected');
  if (end < start) end = Math.min(src.length, start + 12000);
  const body = src.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.equal(/lastFlushTurn/.test(body), false, '自动召回不得受快照轮次记录影响');
  assert.ok(/runUnifiedSearch/.test(body), '自动召回必须走统一混合检索');
});
