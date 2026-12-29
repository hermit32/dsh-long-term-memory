/**
 * v2.3.2：Worker 主动释放/空闲释放不计失败，并驱动 runtime.json 刷新。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';
import { EmbeddingClient } from '../lib/embedding/client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = process.env.FEIYU_TEST_PYTHON ?? 'C:\\memory-workspace\\runtime\\embedding\\python\\python.exe';
const WORKER = path.join(HERE, 'fixtures', 'mock_embed_worker.py');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(read, predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await read(); if (predicate(last)) return last; } catch {}
    await sleep(50);
  }
  assert.fail(`等待超时：${JSON.stringify(last)}`);
}

test('EmbeddingClient 空闲释放不计入 failure，并触发生命周期回调', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-client-232-'));
  await writeFile(path.join(dir, 'model_int8.onnx'), 'mock');
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}));
  let callbacks = 0;
  const client = new EmbeddingClient({
    embeddingEnabled: true, embeddingThreads: 1, embeddingKeepAlive: false,
    embeddingIdleSeconds: 0.05, embeddingPython: PY, embeddingWorker: WORKER, embeddingModelDir: dir,
    embeddingColdTimeoutMs: 30000, embeddingWarmTimeoutMs: 10000,
  }, { onLifecycle: () => { callbacks += 1; } });
  await client.embedOne('合成空闲释放测试');
  assert.equal(client.stats.spawns, 1);
  await waitFor(() => client.stats, (s) => s.idleReleases >= 1, 5000);
  await sleep(20);
  assert.equal(client.stats.idleReleases, 1, '空闲释放计数只增加一次');
  assert.equal(client.failures, 0, '正常 shutdown 不得计入失败');
  assert.equal(client.lastError, '', '正常 shutdown 不得留下 worker-exit 错误');
  assert.equal(client.diagnostics().pid, null);
  assert.ok(callbacks > 0, '主动/空闲释放必须通知诊断回调');
});

test('旧 c2 索引在启动时按版本迁移重建，并记录迁移原因', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-migrate-232-'));
  const workspace = path.join(dir, '阿澈');
  const memoryDir = path.join(dir, 'memories');
  const globalMemoryDir = path.join(dir, 'global');
  const modelDir = path.join(dir, 'model');
  await mkdir(workspace, { recursive: true });
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, 'model_int8.onnx'), 'mock');
  let n = 0;
  const seed = new MemoryStore({ memoryDir, maxActiveMemories: 500, globalMemoryDir, idFactory: () => `mem-${String(++n).padStart(8, '0')}` });
  await seed.init();
  await seed.add({ content: '合成迁移测试：旧索引应迁移。', summary: '迁移测试', tags: ['合成'] });
  await seed.close();

  const oldDir = path.join(memoryDir, 'vectors', 'bge-m3-onnx-int8');
  await mkdir(oldDir, { recursive: true });
  const vec = new Float32Array(1024); vec[0] = 1;
  await writeFile(path.join(oldDir, 'vectors.bin'), Buffer.from(vec.buffer));
  await writeFile(path.join(oldDir, 'index.json'), JSON.stringify({ version: 1, dim: 1024, builtAt: '2026-12-18T00:00:00Z', chunks: [{ source: 'active', id: 'mem-a0000001', chunk: 0, total: 1, hash: 'old', slot: 0, ts: '2026-12-18T00:00:00Z', status: 'current' }] }));
  await writeFile(path.join(oldDir, 'manifest.json'), JSON.stringify({ version: 1, modelTag: 'bge-m3-onnx-int8', modelVersion: 'v1', dim: 1024, chunkVersion: 'c2', chunkChars: 420, overlap: 60, builtAt: '2026-12-18T00:00:00Z', entries: 1, chunks: 1, bytes: 4096 }));

  const effects = [];
  const ctx = {
    logger: { warn() {} },
    tools: { register() { return () => {}; } },
    on() { return () => {}; },
    effect(factory) { const d = factory(); if (typeof d === 'function') effects.push(d); return d; },
    get(name) { if (name === 'agents') return { list: () => [], roots: () => [] }; return undefined; },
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
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });
  await apply(ctx, {
    privateWorkspace: workspace, memoryDir, globalMemoryDir,
    curatorEnabled: false, dreamingEnabled: false, deepEnabled: false,
    embeddingEnabled: true, embeddingKeepAlive: true, embeddingIdleSeconds: 900,
    embeddingPython: PY, embeddingWorker: WORKER, embeddingModelDir: modelDir,
    embeddingThreads: 1, embeddingColdTimeoutMs: 30000, embeddingWarmTimeoutMs: 10000,
  });
  const runtime = await waitFor(
    () => readFile(path.join(memoryDir, 'runtime.json'), 'utf8').then(JSON.parse),
    (rt) => rt?.embedding?.bootstrap?.built === true && rt?.embedding?.readiness?.syncRunning === false,
    15000,
  );
  assert.equal(runtime.embedding.bootstrap.cause, 'version-migration');
  assert.match(runtime.embedding.bootstrap.previousReason, /chunk-version-mismatch:c2/);
  assert.equal(runtime.embedding.index.ok, true);
  assert.equal(runtime.embedding.index.entries, 1);
});

test('插件 runtime.json 在 worker 空闲释放后刷新 PID/idleReleases/failures', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-runtime-232-'));
  const workspace = path.join(dir, '阿澈');
  const memoryDir = path.join(dir, 'memories');
  const globalMemoryDir = path.join(dir, 'global');
  const modelDir = path.join(dir, 'model');
  await mkdir(workspace, { recursive: true });
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, 'model_int8.onnx'), 'mock');

  let n = 0;
  const seed = new MemoryStore({ memoryDir, maxActiveMemories: 500, globalMemoryDir, idFactory: () => `mem-${String(++n).padStart(8, '0')}` });
  await seed.init();
  await seed.add({ content: '合成诊断测试记忆：用于触发 worker 空闲释放。', summary: '诊断测试记忆', tags: ['合成'] });
  await seed.close();

  const effects = [];
  const handlers = new Map();
  const ctx = {
    logger: { warn() {} },
    tools: { register() { return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { const d = factory(); if (typeof d === 'function') effects.push(d); return d; },
    get(name) { if (name === 'agents') return { list: () => [], roots: () => [] }; return undefined; },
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
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });

  await apply(ctx, {
    privateWorkspace: workspace, memoryDir, globalMemoryDir,
    curatorEnabled: false, dreamingEnabled: false, deepEnabled: false,
    embeddingEnabled: true, embeddingKeepAlive: false, embeddingIdleSeconds: 1,
    embeddingPython: PY, embeddingWorker: WORKER, embeddingModelDir: modelDir,
    embeddingThreads: 1, embeddingColdTimeoutMs: 30000, embeddingWarmTimeoutMs: 10000,
  });

  const runtime = await waitFor(
    () => readFile(path.join(memoryDir, 'runtime.json'), 'utf8').then(JSON.parse),
    (rt) => rt?.embedding?.bootstrap?.built === true
      && rt?.embedding?.readiness?.readyAt !== null
      && rt?.embedding?.pid === null
      && rt?.embedding?.stats?.idleReleases >= 1
      && rt?.embedding?.retriever?.pending === 0,
    15000,
  );
  assert.equal(runtime.embedding.failures, 0, 'runtime 不得把正常空闲释放显示为失败');
  assert.equal(runtime.embedding.lastError, '');
  assert.equal(runtime.embedding.index.ok, true);
  assert.equal(runtime.embedding.readiness.rebuilding, false);
  assert.equal(runtime.embedding.readiness.syncRunning, false);
});
