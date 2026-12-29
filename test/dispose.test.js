import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';

// 2C-2：版本断言从 package.json 动态读取，实验室版本演进不再需要改测试。
const PKG_VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

function makeContext() {
  const tools = new Map();
  const routes = new Map();
  const disposers = [];
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on() { return () => {}; },
    effect(factory) { const disposer = factory(); if (typeof disposer === 'function') disposers.push(disposer); return disposer; },
    get(name) {
      if (name === 'agents') return { list: () => [], roots: () => [], get: () => undefined };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'qwe', model: 'deepseek-v4.1-flash-1214' }) };
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (factory) => factory(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register(route) { routes.set(route.path, route); return () => {}; } }, effect: (factory) => factory() });
    },
  };
  return { ctx, tools, routes, disposers };
}

async function base(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dispose-test-'));
  const workspace = path.join(root, '阿澈');
  await mkdir(workspace, { recursive: true });
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  return { root, workspace, memoryDir: path.join(root, 'memories'), globalMemoryDir: path.join(root, 'global') };
}

test('dispose 会关闭服务、冲刷写入并释放锁，之后可安全重复加载', async (t) => {
  const { workspace, memoryDir, globalMemoryDir } = await base(t);
  const first = makeContext();
  await apply(first.ctx, { privateWorkspace: workspace, memoryDir, globalMemoryDir, curatorEnabled: false, dreamingEnabled: false });
  assert.equal(first.tools.size, 20);
  await Promise.all(first.disposers.map((dispose) => dispose()));
  // 写链冲刷：运行时诊断仍可解析
  const runtime = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(runtime.packageVersion, PKG_VERSION);
  const files = await readdir(memoryDir);
  assert.ok(!files.includes('curator.lock'), 'dispose 后不应残留 curator 锁');
  assert.ok(!files.includes('deepmem.lock'), 'dispose 后不应残留深度锁');

  // 重复加载同一目录
  const second = makeContext();
  await apply(second.ctx, { privateWorkspace: workspace, memoryDir, globalMemoryDir, curatorEnabled: false, dreamingEnabled: false });
  assert.equal(second.tools.size, 20);
  const runtimeReloaded = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(runtimeReloaded.status, 'ok');
  await Promise.all(second.disposers.map((dispose) => dispose()));
});

test('dispose 后重复调用自身不会抛错（幂等清理）', async (t) => {
  const { workspace, memoryDir, globalMemoryDir } = await base(t);
  const { ctx, disposers } = makeContext();
  await apply(ctx, { privateWorkspace: workspace, memoryDir, globalMemoryDir, curatorEnabled: false, dreamingEnabled: false });
  for (const dispose of disposers) await dispose();
  for (const dispose of disposers) await dispose();
  assert.ok(true);
});

test('dispose 会中止在途模型请求（避免流连接拖住宿主退出）', async (t) => {
  const { CuratorService } = await import('../lib/curator.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'dispose-abort-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const llm = {
    async *stream(options) {
      await new Promise((resolve, reject) => {
        if (options.signal?.aborted) { reject(new Error('aborted')); return; }
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      yield { type: 'text-delta', text: 'never' };
    },
  };
  const service = new CuratorService({
    store: { memoryDir: root, journal: async () => {} },
    llm,
    route: { provider: 'qwe', model: 'deepseek-v4.1-flash-1214' },
    config: { curatorTimeoutMs: 120000 },
  });
  await service.init();
  const pending = service.callLlm('s', 't', 100, 'test').catch((error) => error);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const startedAt = Date.now();
  await service.close();
  const result = await pending;
  assert.ok(Date.now() - startedAt < 3000, 'close() 后请求应立即结束');
  assert.ok(result instanceof Error, '在途请求应以错误结束');
  const afterClose = await service.callLlm('s', 't', 100, 'test');
  assert.equal(afterClose.skipped, true);
  assert.equal(afterClose.reason, 'closed');
});
