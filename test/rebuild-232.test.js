/**
 * v2.3.2：索引重建期间并发的增删改、归档与恢复/遗忘场景最终一致性回归。
 * 上一轮失败案例：期望 121 个键、实际 123 个键；本测试固定该场景并增加第二轮交错变更。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/index.js';
import { MemoryStore, parseEntries } from '../lib/store.js';
import { contentHash } from '../lib/embedding/client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = process.env.FEIYU_TEST_PYTHON ?? 'C:\\memory-workspace\\runtime\\embedding\\python\\python.exe';
const WORKER = path.join(HERE, 'fixtures', 'slow_embed_worker.py');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(read, predicate, timeoutMs = 30000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch {}
    await sleep(intervalMs);
  }
  assert.fail(`等待超时，最后状态：${JSON.stringify(last)}`);
}

test('重建期间两轮交错变更、删除、归档与恢复后，索引与当前源完全一致', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-rebuild-232-'));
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
  const ids = [];
  for (let i = 0; i < 120; i += 1) {
    const entry = await seed.add({ content: `合成并发测试记忆 ${i}：主题词 beta${i}`, summary: `合成条目 ${i}`, tags: ['合成并发'], category: 'test.concurrent', importance: 1 });
    ids.push(entry.id);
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
    maxActiveMemories: 120, memoirEnabled: true, coreEnabled: true, maxSnapshotsPerSession: 8,
  });
  const pending = [];
  const agent = {
    session: { id: 'synthetic-rebuild-session', header: { id: 'synthetic-rebuild-session', cwd: workspace }, snapshotEvents: () => [], deriveMessages: () => [] },
    model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
    inbox: { nextStep: pending, replace: () => false, remove: () => true },
    inject: (message) => pending.push(message),
  };
  agents.set(agent.session.id, agent);
  const call = (name, args) => tools.get(name).execute(args, { agent });

  // 第一轮：修改、删除、新增（容量归档）——全部发生在重建完成前。
  await call('memory_update', { id: ids[4], content: `合成并发测试记忆 ${ids[4]}：已修改 gamma-update-1`, reason: 'synthetic-update' });
  await call('memory_forget', { id: ids[1], reason: 'synthetic-delete' });
  const addA = await call('memory_add', { content: '合成并发测试记忆：新增甲 delta-new-a', summary: '新增甲', tags: ['合成并发'] });
  const addB = await call('memory_add', { content: '合成并发测试记忆：新增乙 delta-new-b', summary: '新增乙', tags: ['合成并发'] });
  const addAId = /(mem-[0-9a-f]{8})/.exec(addA)?.[1] ?? '';
  const addBId = /(mem-[0-9a-f]{8})/.exec(addB)?.[1] ?? '';
  assert.ok(addAId && addBId);
  handlers.get('session/event')({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 1 } });

  // 第二轮：重建仍在进行时再次修改、删除、新增；验证“对账期间再次变化”。
  await sleep(1100);
  await call('memory_update', { id: ids[5], content: `合成并发测试记忆 ${ids[5]}：已修改 gamma-update-2`, reason: 'synthetic-update-2' });
  await call('memory_forget', { id: ids[6], reason: 'synthetic-delete-2' });
  const addC = await call('memory_add', { content: '合成并发测试记忆：新增丙 delta-new-c', summary: '新增丙', tags: ['合成并发'] });
  const addCId = /(mem-[0-9a-f]{8})/.exec(addC)?.[1] ?? '';
  assert.ok(addCId);
  // 从冷库恢复第一条（第一轮被容量归档）入口；容量约束会保护新恢复项并把另一条旧活跃项归档。
  const restored = await call('memory_restore', { id: ids[0] });
  assert.match(restored, /已恢复/);
  handlers.get('session/event')({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn: 2 } });

  const runtime = await waitFor(
    () => readFile(path.join(memoryDir, 'runtime.json'), 'utf8').then(JSON.parse),
    (rt) => rt?.embedding?.bootstrap?.built === true
      && rt?.embedding?.readiness?.rebuilding === false
      && rt?.embedding?.readiness?.syncRunning === false
      && rt?.embedding?.retriever?.pending === 0,
    30000,
  );
  const activeRaw = parseEntries(await readFile(path.join(memoryDir, 'raw_memories.md'), 'utf8')).filter((e) => e.status !== 'deleted');
  const archivedRaw = parseEntries(await readFile(path.join(memoryDir, 'archive', 'raw_memories.md'), 'utf8').catch(() => ''));
  const index = JSON.parse(await readFile(path.join(memoryDir, 'vectors', 'bge-m3-onnx-int8', 'index.json'), 'utf8'));
  const idxKeys = new Set(index.chunks.map((r) => `${r.source}:${r.id}`));
  const textOf = (e) => `${e.summary ?? ''}\n${e.content ?? ''}`.trim();
  const expected = new Map();
  for (const e of activeRaw) expected.set(`active:${e.id}`, textOf(e));
  for (const e of archivedRaw) expected.set(`archive:${e.id}`, textOf(e));
  const rows = (id) => index.chunks.filter((r) => r.id === id);
  const missing = [...expected.keys()].filter((k) => !idxKeys.has(k));
  const extra = [...idxKeys].filter((k) => !expected.has(k));

  assert.equal(expected.size, 121, '合成源应为 120 active + 1 archive');
  assert.equal(missing.length, 0, `索引缺失: ${missing.join(',')}`);
  assert.equal(extra.length, 0, `索引多余: ${extra.join(',')}`);
  assert.equal(rows(ids[1]).length, 0, '第一轮删除必须移除索引');
  assert.equal(rows(ids[6]).length, 0, '第二轮删除必须移除索引');
  assert.equal(idxKeys.has(`active:${ids[0]}`), true, '从冷库恢复后应回到 active 键');
  assert.equal(idxKeys.has(`archive:${ids[0]}`), false, '恢复后旧 archive 键必须移除');
  assert.equal(archivedRaw.length, 1, '容量约束应保留 1 条归档项');
  for (const entry of archivedRaw) {
    assert.equal(idxKeys.has(`archive:${entry.id}`), true, `归档项应索引: ${entry.id}`);
    assert.equal(idxKeys.has(`active:${entry.id}`), false, `归档项不得保留旧 active 键: ${entry.id}`);
  }
  for (const id of [addAId, addBId, addCId]) assert.equal(idxKeys.has(`active:${id}`), true, `新增项应索引: ${id}`);
  for (const id of [ids[4], ids[5]]) {
    const entry = activeRaw.find((e) => e.id === id);
    assert.ok(entry, `修改项仍应存在: ${id}`);
    assert.ok(rows(id).length > 0);
    assert.ok(rows(id).every((r) => r.hash === contentHash(textOf(entry))), `修改项哈希必须更新: ${id}`);
  }
  assert.equal(runtime.embedding.bootstrap.cause, 'first-build');
  assert.equal(runtime.embedding.bootstrap.sync?.missingAfter, 0);
});
