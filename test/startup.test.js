import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from './helpers.js';
import { apply, VOLATILE_KEYS } from '../lib/index.js';

// 2C-2：版本断言从 package.json 动态读取，实验室版本演进不再需要改测试。
const PKG_VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

function fakeContext() {
  const tools = new Map();
  const routes = new Map();
  const handlers = new Map();
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { return factory(); },
    get(name) {
      if (name === 'agents') return { list: () => [], roots: () => [], get: () => undefined };
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (factory) => factory(), settings: { configure() {} } });
      if (deps.includes('webServer')) {
        callback({ webServer: { register(route) { routes.set(route.path, route); return () => {}; } }, effect: (factory) => factory() });
      }
    },
  };
  return { ctx, tools, routes, handlers };
}

/** 模拟 host：所有 volatile 字段都以 Ref 形式传入。 */
function withRefs(values) {
  const raw = { ...values };
  for (const key of VOLATILE_KEYS) {
    if (raw[key] === undefined) continue;
    const value = raw[key];
    raw[key] = { get: () => value };
  }
  return raw;
}

async function setup(t) {
  const dir = await makeTempDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const base = {
    privateWorkspace: workspace,
    memoryDir,
    globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false,
    dreamingEnabled: false,
  };
  return { dir, workspace, memoryDir, base };
}

test('所有 volatile 配置以 Ref 传入时插件能正常加载（回归：deepMaxOutputTokensCap）', async (t) => {
  const { workspace, memoryDir, base } = await setup(t);
  const { ctx, tools, routes } = fakeContext();
  await apply(ctx, withRefs(base));
  assert.equal(tools.size, 20, '二十个工具都应该注册成功');
  assert.equal(routes.size, 11, '记忆接口应全部注册');
  const runtime = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(runtime.packageVersion, PKG_VERSION);
  assert.equal(runtime.status, 'ok');
  assert.equal(runtime.applyCompleted, true);
  assert.equal(runtime.tools, 20);
  assert.equal(runtime.errors.length, 0);
  assert.ok(workspace);
});

test('加载失败时 runtime.json 记录 failed，而不是残留旧版本状态', async (t) => {
  const { memoryDir, base } = await setup(t);
  const { ctx } = fakeContext();
  // 先写一份"旧版本成功"的假状态，模拟残留
  await mkdir(memoryDir, { recursive: true });
  await apply(ctx, withRefs(base));
  const before = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(before.status, 'ok');

  // 再模拟一次失败加载：缺少 privateWorkspace
  const broken = { ...base };
  delete broken.privateWorkspace;
  await assert.rejects(() => apply(fakeContext().ctx, broken), /privateWorkspace/);
  const after = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(after.status, 'failed');
  assert.equal(after.applyCompleted, false);
  assert.match(after.error, /privateWorkspace/);
  assert.ok(after.failedAt, '失败记录必须带时间戳');
  assert.notEqual(after.startedAt, before.startedAt, '失败记录必须覆盖旧 startedAt');
});

test('失败记录覆盖旧状态：不会把上一版本的成功状态当成当前状态', async (t) => {
  const { memoryDir, base } = await setup(t);
  const { ctx } = fakeContext();
  await apply(ctx, withRefs(base));
  const before = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));

  const broken = { ...base, privateWorkspace: '' };
  await assert.rejects(() => apply(fakeContext().ctx, broken), /privateWorkspace/);
  const after = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(after.status, 'failed');
  assert.equal(after.packageVersion, PKG_VERSION);
  assert.equal(after.applyCompleted, false);
  assert.notEqual(after.startedAt, before.startedAt, '失败记录必须带新的 startedAt');
});
