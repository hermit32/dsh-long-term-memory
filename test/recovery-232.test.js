/**
 * v2.3.2：慢向量索引重建期间首轮快照/关键词降级可用，索引就绪后的下一轮自动恢复混合检索。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = process.env.FEIYU_TEST_PYTHON ?? 'C:\\memory-workspace\\runtime\\embedding\\python\\python.exe';
const WORKER = path.join(HERE, 'fixtures', 'slow_embed_worker.py');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sourceOf = (m) => m?.source?.kind;

async function waitFor(read, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await read(); if (predicate(last)) return last; } catch {}
    await sleep(100);
  }
  assert.fail(`等待超时：${JSON.stringify(last)}`);
}

test('慢索引重建不阻塞首轮快照与关键词降级，就绪后的下一轮恢复混合检索', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-recovery-232-'));
  const workspace = path.join(dir, '阿澈');
  const memoryDir = path.join(dir, 'memories');
  const globalMemoryDir = path.join(dir, 'global');
  const modelDir = path.join(dir, 'model');
  await mkdir(workspace, { recursive: true });
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, 'model_int8.onnx'), 'synthetic-model');

  let nextId = 0;
  const seed = new MemoryStore({ memoryDir, maxActiveMemories: 500, globalMemoryDir, now: () => new Date('2026-12-18T12:00:00Z'), idFactory: () => `mem-${String(++nextId).padStart(8, '0')}` });
  await seed.init();
  for (let i = 0; i < 40; i += 1) {
    await seed.add({ content: `合成恢复测试记忆 ${i}：主题码 R${i} 可用于检索。`, summary: `合成恢复条目 R${i}`, tags: ['合成恢复'] });
  }
  await seed.close();

  const oldBatch = process.env.FEIYU_SLOW_BATCH_MS;
  const oldSingle = process.env.FEIYU_SLOW_SINGLE_MS;
  process.env.FEIYU_SLOW_BATCH_MS = '420';
  process.env.FEIYU_SLOW_SINGLE_MS = '1';

  const handlers = new Map();
  const tools = new Map();
  const agents = new Map();
  const effects = [];
  const registry = { list: () => [...agents.values()], roots: () => [...agents.values()], get: (id) => agents.get(id) };
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { const d = factory(); if (typeof d === 'function') effects.push(d); return d; },
    get(name) {
      if (name === 'agents') return registry;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) };
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (f) => f(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register: () => () => {} }, effect: (f) => f() });
    },
  };
  t.after(async () => {
    for (const dispose of effects.reverse()) {
      try { const v = dispose(); if (v && typeof v.then === 'function') await v; } catch {}
    }
    if (oldBatch === undefined) delete process.env.FEIYU_SLOW_BATCH_MS; else process.env.FEIYU_SLOW_BATCH_MS = oldBatch;
    if (oldSingle === undefined) delete process.env.FEIYU_SLOW_SINGLE_MS; else process.env.FEIYU_SLOW_SINGLE_MS = oldSingle;
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });

  await apply(ctx, {
    privateWorkspace: workspace, memoryDir, globalMemoryDir,
    curatorEnabled: false, dreamingEnabled: false, deepEnabled: false,
    retrievalEnabled: true, embeddingEnabled: true, embeddingKeepAlive: true,
    embeddingPython: PY, embeddingWorker: WORKER, embeddingModelDir: modelDir,
    embeddingThreads: 1, embeddingBatchSize: 16, embeddingColdTimeoutMs: 60000, embeddingWarmTimeoutMs: 30000,
    maxActiveMemories: 500, memoirEnabled: true, coreEnabled: true,
  });
  const history = [];
  const pending = [];
  const agent = {
    session: { id: 'synthetic-recovery-session', header: { id: 'synthetic-recovery-session', cwd: workspace }, snapshotEvents: () => [], deriveMessages: () => history },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    inbox: { nextStep: pending, replace: () => false, remove: () => true },
    inject: (message) => pending.push(message),
  };
  agents.set(agent.session.id, agent);
  const selection = { provider: 'deepseek-account', model: 'deepseek-flash' };
  const userMessage = (text) => ({ id: `u-${Math.random()}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  const preStep = (messages) => handlers.get('agent/pre-step')({ agent, messages, modelSelection: selection, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }));

  // 首轮立即发送：此时 40 条 / 3 个 embedding 批次的重建尚未结束。
  const rt0 = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8').catch(() => '{}'));
  assert.notEqual(rt0?.embedding?.bootstrap?.built, true, '测试前提：首轮必须在索引重建完成前发送');
  const first = await preStep([userMessage('还记得 R17 吗')]);
  assert.equal(first.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 1, '慢索引重建不得阻塞完整快照');
  assert.equal(first.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 1, '索引未就绪时自动召回可走关键词降级');
  history.push(...first.messages);

  const log1 = await readFile(path.join(memoryDir, 'retrieval_log.jsonl'), 'utf8').catch(() => '');
  assert.match(log1, /"trigger":"vector".*"skippedReason":"index-not-ready"/, '必须记录 index-not-ready 降级');

  const ready = await waitFor(
    () => readFile(path.join(memoryDir, 'runtime.json'), 'utf8').then(JSON.parse),
    (rt) => rt?.embedding?.bootstrap?.built === true
      && rt?.embedding?.index?.ok === true
      && typeof rt?.embedding?.readiness?.readyAt === 'string'
      && rt?.embedding?.readiness?.rebuilding === false
      && rt?.embedding?.readiness?.syncRunning === false,
    30000,
  );
  assert.equal(ready.embedding.bootstrap.cause, 'first-build');

  // 第二轮的 claim 只带新用户消息；history 中已有首轮快照，不应重复注入。
  const second = await preStep([userMessage('合成恢复测试记忆 18：主题码 R18 可用于检索。')]);
  assert.equal(second.messages.filter((m) => sourceOf(m) === 'feiyu-memory').length, 0, '历史已有快照时不得重复完整快照');
  assert.equal(second.messages.filter((m) => sourceOf(m) === 'feiyu-memory-recall').length, 1, '下一轮应正常自动召回');
  const log2 = await readFile(path.join(memoryDir, 'retrieval_log.jsonl'), 'utf8');
  const autoLines = log2.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.trigger === 'auto' && r.injected === true);
  assert.ok(autoLines.some((r) => (r.matchTypes ?? []).includes('语义相关')), '索引就绪后的下一轮应恢复向量语义命中');
  assert.ok(autoLines.filter((r) => (r.matchTypes ?? []).includes('语义相关')).length >= 1);
});
