/**
 * v2.2 门控与路由隔离测试。
 *
 * 覆盖：
 * - 其他工作区 / 子代理的 turn/end 不再污染深度记忆计数（修复 1）；
 * - 记忆后台模型走独立覆盖配置，且与 DSH 默认模型、开发会话模型完全隔离；
 * - 记忆专用渠道不可用时安全暂停，绝不回退到其他供应商。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { CuratorService } from '../lib/curator.js';
import { DeepMemoryService } from '../lib/deepmem.js';

async function makeDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-gating-'));
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function fakeContext(handlers) {
  const tools = new Map();
  const routes = new Map();
  const agents = new Map();
  const registry = { list: () => [...agents.values()], roots: () => [...agents.values()], get: (id) => agents.get(id) };
  const ctx = {
    logger: { warn() {} },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(factory) { return factory(); },
    get(name) {
      if (name === 'agents') return registry;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'qwe', model: 'deepseek-v4.1-flash-1214' }) };
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
      if (deps.includes('settings')) callback({ effect: (factory) => factory(), settings: { configure() {} } });
      if (deps.includes('webServer')) callback({ webServer: { register(route) { routes.set(route.path, route); return () => {}; } }, effect: (factory) => factory() });
    },
  };
  return { ctx, tools, routes, agents };
}

function fakeAgent(cwd, id, extra = {}) {
  return {
    session: {
      id,
      header: { id, cwd, ...extra.header },
      snapshotEvents: () => [],
      deriveMessages: () => [],
    },
    inbox: { nextStep: [], replace: () => false, remove: () => {} },
    inject: () => {},
  };
}

test('其他工作区的 turn/end 不污染深度记忆计数（修复 1）', async (t) => {
  const dir = await makeDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const handlers = new Map();
  const { ctx, agents } = fakeContext(handlers);
  await apply(ctx, {
    privateWorkspace: workspace,
    memoryDir,
    globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false,
    dreamingEnabled: false,
    deepEnabled: true,
  });
  const onEvent = handlers.get('session/event');
  assert.ok(typeof onEvent === 'function', 'session/event 处理器已注册');

  const readPending = async () => {
    try {
      return JSON.parse(await readFile(path.join(memoryDir, 'deepmem.json'), 'utf8')).pendingTurns ?? 0;
    } catch {
      return 0;
    }
  };
  const before = await readPending();

  const fire = async (agent, turn) => {
    agents.set(agent.session.id, agent);
    onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn } });
    await new Promise((resolve) => setTimeout(resolve, 120));
  };

  // 1) 其他工作区：不该计数
  await fire(fakeAgent(path.join(dir, '别的项目'), 'session-other-0001'), 1);
  assert.equal(await readPending(), before, '其他工作区的 turn/end 不得进入深度记忆计数');

  // 2) 子代理会话：不该计数
  await fire(fakeAgent(workspace, 'session-sub-0001', { header: { origin: 'subagent', delegationDepth: 1, parentSession: 'session-root-0001' } }), 1);
  assert.equal(await readPending(), before, '子代理会话不得进入深度记忆计数');

  // 3) 本工作区根会话：正常计数
  await fire(fakeAgent(workspace, 'session-root-0001'), 1);
  assert.equal(await readPending(), before + 1, '本工作区根会话的 turn/end 必须正常计数');
});

test('记忆后台模型独立于 DSH 默认模型与开发会话模型', async () => {
  const seen = [];
  const curator = new CuratorService({
    store: { memoryDir: os.tmpdir() },
    config: { memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-flash', memoryReasoningEffort: 'low' },
    // DSH 默认模型是 qwe/1214；记忆覆盖项必须优先。
    routeProvider: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low', source: 'config-override' }),
    llm: {
      listModels: async (provider) => {
        seen.push(provider);
        if (provider !== 'deepseek-account') throw new Error('UNKNOWN_PROVIDER');
        return [{ id: 'deepseek-flash' }];
      },
      prepareCall: async () => ({ stream: () => (async function* () { yield { type: 'text-delta', text: '{"memories":[]}' }; yield { type: 'finish', finish: { kind: 'stop' } }; })() }),
    },
  });
  const route = curator.effectiveRoute();
  assert.equal(route.provider, 'deepseek-account');
  assert.equal(route.model, 'deepseek-flash');
  assert.equal(route.source, 'config-override');
  assert.equal(curator.routeHealth().fallbackAllowed, false, '禁止回退到其他供应商');
  const result = await curator.callLlm('system', 'hello', 128, 'test');
  assert.ok(result?.text?.includes('memories'), '调用应使用记忆专用供应商');
  assert.deepEqual(seen, ['deepseek-account'], '只允许触碰记忆专用供应商');
});

test('记忆专用渠道不可用时安全暂停，不回退阿里云', async () => {
  let calls = 0;
  const curator = new CuratorService({
    store: { memoryDir: os.tmpdir() },
    config: { memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-flash' },
    routeProvider: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', source: 'config-override' }),
    llm: {
      listModels: async () => { throw new Error('UNKNOWN_PROVIDER'); },
      prepareCall: async () => { calls += 1; throw new Error('不应发起请求'); },
    },
  });
  const first = await curator.callLlm('system', 'x', 64, 'test');
  assert.equal(first.skipped, true);
  assert.equal(first.reason, 'route-unavailable');
  const health = curator.routeHealth();
  assert.equal(health.blocked, true, '渠道不可用时进入熔断');
  assert.equal(health.provider, 'deepseek-account', '熔断期间仍指向记忆专用渠道，不切换');
  // 熔断期内不再尝试任何请求
  const second = await curator.callLlm('system', 'x', 64, 'test');
  assert.equal(second.reason, 'route-blocked');
  assert.equal(calls, 0, '熔断期间必须零请求（既不重试也不换供应商）');
});

test('服务层保留插件传入的 routeProvider（生产插件只传白名单安全路由）', async () => {
  const curator = new CuratorService({
    store: { memoryDir: os.tmpdir() },
    config: {},
    routeProvider: () => ({ provider: 'qwe', model: 'deepseek-v4.1-flash-1214', source: 'dsh-default' }),
    llm: { listModels: async () => [{ id: 'x' }] },
  });
  const route = curator.effectiveRoute();
  assert.equal(route.source, 'dsh-default');
  assert.equal(curator.routeHealth().blocked, false);
});
