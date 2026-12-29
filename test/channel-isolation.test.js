/**
 * v2.2.1 渠道隔离专项测试。
 *
 * 覆盖任务书 11 项：
 *  1. 三套模型并存且互不影响
 *  2. 专用配置缺失时不回退阿里云
 *  3. 非法/不完整配置、账号失效、接口异常时安全暂停
 *  4. 首次调用、重试、补偿都不跨供应商
 *  5. DeepSeek 账号聊天正常注入与检索
 *  6. 非授权渠道拿不到私人记忆（快照/召回/工具/压缩恢复）
 *  7. 同一会话跨供应商切换时阻止继续发送
 *  8. 渠道无法识别时安全拒绝
 *  9. 其他工作区不受影响
 * 10. 24 组评测无退化（在 eval-and-log.test.js 中另有断言）
 * 11. 重新加载与配置 Ref 兼容
 *
 * 全部使用合成数据与模拟供应商，不触达真实网络。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply, VOLATILE_KEYS } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';
import {
  resolveMemoryRoute, chatVerdict, CHANNEL_NOTICE,
  MEMORY_PROVIDER_ALLOWLIST, SAFE_MEMORY_ROUTE, isPrivateEvent, historyHasPrivateContext,
} from '../lib/channel-guard.js';
import { CuratorService } from '../lib/curator.js';

async function makeDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-channel-'));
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

const ALLOWED = { provider: 'deepseek-account', model: 'deepseek-flash' };
const ALIYUN = { provider: 'qwe', model: 'deepseek-v4.1-flash-1214' };

function makeAgent({ workspace, id = 'session-ch-1', selection = ALLOWED, events = [] }) {
  const messages = [];
  const injected = [];
  return {
    messages,
    injected,
    agent: {
      session: { id, header: { id, cwd: workspace }, deriveMessages: () => messages, snapshotEvents: () => events },
      model: { current: () => selection },
      modelSelection: () => ({ lastUsed: selection, pending: null }),
      inbox: { nextStep: [], replace: () => false, remove: () => {} },
      inject(message) { injected.push(message); messages.push(message); },
    },
  };
}

async function setup(t, config = {}, seed = true) {
  const dir = await makeDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  if (seed) {
    const store = new MemoryStore({ memoryDir, now: () => new Date('2026-11-20T12:00:00Z'), idFactory: (() => { let n = 0; return () => `mem-${String(++n).padStart(8, '0')}`; })() });
    await store.init();
    await store.add({ content: '用户种了一盆薄荷，长得很旺，香气清新，喜欢晒太阳', summary: '薄荷盆栽', tags: ['宠物'], category: 'life.people', importance: 2 });
  }
  const handlers = new Map();
  const { ctx, tools, routes, agents } = fakeContext(handlers);
  await apply(ctx, {
    privateWorkspace: workspace,
    memoryDir,
    globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false,
    dreamingEnabled: false,
    deepEnabled: false,
    ...config,
  });
  return { dir, workspace, memoryDir, handlers, tools, routes, agents, ctx };
}

test('1) 三套模型并存：全局默认、开发会话、后台记忆互不影响', async (t) => {
  const { dir } = await setup(t);
  const runtime = JSON.parse(await readFile(path.join(dir, 'memories', 'runtime.json'), 'utf8'));
  const background = runtime.channel?.background ?? null;
  assert.equal(background?.provider, 'deepseek-account');
  assert.equal(background?.model, 'deepseek-flash');
  assert.equal(background?.source, 'safe-default');
  // 全局默认（qwe/1214）与开发会话（qwe/1017）都不应出现在记忆路由里
  assert.ok(!JSON.stringify(background).includes('1017'));
  assert.ok(!JSON.stringify(background).includes('1214'));
  assert.deepEqual(runtime.channel?.allowlist, ['deepseek-account']);
});

test('2) 专用配置缺失 → 使用白名单安全默认值，绝不回退阿里云', async (t) => {
  await setup(t, {});
  const verdict = resolveMemoryRoute({});
  assert.equal(verdict.ok, true);
  assert.deepEqual({ p: verdict.route.provider, m: verdict.route.model }, { p: 'deepseek-account', m: 'deepseek-flash' });
  assert.equal(verdict.route.source, 'safe-default');
  assert.equal(verdict.route.reasoningEffort, 'low');
});

test('3a) 非法渠道 / 不完整配置 / 非法模型 / 不支持推理强度 → 安全暂停', () => {
  const cases = [
    [{ memoryModelProvider: 'qwe', memoryModel: 'deepseek-v4.1-flash-1214' }, 'provider-not-allowed'],
    [{ memoryModelProvider: 'qwen-plus' }, 'provider-not-allowed'],
    [{ memoryModelProvider: 'deepseek-account' }, 'incomplete-config'],
    [{ memoryModel: 'deepseek-flash' }, 'incomplete-config'],
    [{ memoryModelProvider: 'deepseek-account', memoryModel: 'gpt-4o' }, 'model-not-allowed'],
    [{ memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-flash', memoryReasoningEffort: 'medium' }, 'reasoning-effort-not-supported'],
  ];
  for (const [config, reason] of cases) {
    const verdict = resolveMemoryRoute(config);
    assert.equal(verdict.ok, false, `${JSON.stringify(config)} 应被拒绝`);
    assert.equal(verdict.reason, reason);
    assert.equal(verdict.route, null, '被拒绝时不得给出任何路由');
  }
  assert.deepEqual([...MEMORY_PROVIDER_ALLOWLIST], ['deepseek-account']);
  assert.equal(SAFE_MEMORY_ROUTE.provider, 'deepseek-account');
});

test('3b) 账号失效 / 接口异常 → 熔断暂停，仍指向白名单渠道', async () => {
  let calls = 0;
  const curator = new CuratorService({
    store: { memoryDir: os.tmpdir() },
    config: { memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-flash' },
    routeProvider: () => ({ ...ALLOWED, source: 'config-allowed' }),
    llm: {
      listModels: async () => [{ id: 'deepseek-flash' }],
      prepareCall: async () => { calls += 1; throw new Error('ACCOUNT_SIGN_IN_REQUIRED'); },
    },
  });
  const first = await curator.callLlm('s', 'x', 64, 'test');
  assert.equal(first.skipped, true);
  assert.equal(first.reason, 'route-unavailable');
  assert.ok(calls >= 1);
  const before = calls;
  const second = await curator.callLlm('s', 'x', 64, 'test');
  assert.equal(second.reason, 'route-blocked');
  assert.equal(calls, before, '熔断期间零请求');
  const health = curator.routeHealth();
  assert.equal(health.blocked, true);
  assert.equal(health.provider, 'deepseek-account');
  assert.equal(health.fallbackAllowed, false);
});

test('4) 首次调用 / 重试 / 补偿都只走白名单渠道', async () => {
  const seen = [];
  const curator = new CuratorService({
    store: { memoryDir: os.tmpdir() },
    config: { memoryModelProvider: 'deepseek-account', memoryModel: 'deepseek-flash' },
    routeProvider: () => ({ ...ALLOWED, source: 'config-allowed' }),
    llm: {
      listModels: async () => [{ id: 'deepseek-flash' }],
      prepareCall: async ({ provider, model }) => {
        seen.push(`${provider}/${model}`);
        // 第一次抛错触发重试；第二次返回截断，触发升档重试
        if (seen.length === 1) throw new Error('temporary provider error');
        return { stream: () => (async function* () { yield { type: 'text-delta', text: '{"ok":true}' }; yield { type: 'finish', finish: { kind: 'stop' } }; })() };
      },
    },
  });
  const result = await curator.callLlm('s', 'x', 64, 'test');
  assert.ok(result.text.includes('ok'));
  assert.ok(seen.length >= 2, '应发生重试');
  assert.deepEqual([...new Set(seen)], ['deepseek-account/deepseek-flash'], '所有重试都必须同一个白名单渠道');
});

test('5) DeepSeek 账号渠道：注入与检索都正常', async (t) => {
  const { handlers, agents, workspace, tools } = await setup(t);
  const { agent } = makeAgent({ workspace, selection: ALLOWED });
  agents.set(agent.session.id, agent);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '薄荷长得怎么样' }], source: { kind: 'user' } }];
  const decision = await onPreStep({ agent, messages, modelSelection: { ...ALLOWED, reasoningEffort: 'low' }, turn: 1, step: 0 }, async () => ({ messages }));
  const recall = decision.messages.filter((m) => m?.source?.kind === 'feiyu-memory-recall');
  assert.equal(recall.length, 1, '授权渠道应正常注入召回');

  const search = tools.get('memory_search');
  const out = await search.execute({ query: '薄荷' }, { agent });
  assert.match(out, /薄荷/, '授权渠道应能读到记忆正文');
});

test('6) 非授权渠道：快照、召回、工具、压缩恢复都拿不到私人记忆', async (t) => {
  const { handlers, agents, workspace, tools } = await setup(t);
  const { agent, messages: agentMessages } = makeAgent({ workspace, selection: ALIYUN });
  agents.set(agent.session.id, agent);

  // 6.1 召回/快照注入全部被拦
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '薄荷长得怎么样' }], source: { kind: 'user' } }];
  const decision = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 1, step: 0 }, async () => ({ messages }));
  const privateOnes = decision.messages.filter((m) => ['feiyu-memory', 'feiyu-memory-recall'].includes(m?.source?.kind));
  assert.equal(privateOnes.length, 0, '非授权渠道不得收到任何私人记忆消息');
  const notice = decision.messages.filter((m) => m?.source?.kind === 'feiyu-channel-notice');
  assert.equal(notice.length, 1, '应给出一条非私人的本地提示');
  assert.equal(notice[0].content[0].text, CHANNEL_NOTICE);
  assert.ok(!/薄荷|记忆正文/.test(notice[0].content[0].text), '提示本身不得含私人内容');

  // 6.2 工具全部只回提示
  for (const name of ['memory_search', 'memory_lookup', 'memory_recall', 'memory_status', 'memory_memoir', 'memory_trace']) {
    const tool = tools.get(name);
    if (!tool) continue;
    const out = await tool.execute({ query: '薄荷', id: 'mem-00000001', action: 'status', scope: 'all' }, { agent });
    assert.equal(out, CHANNEL_NOTICE, `${name} 在非授权渠道必须只返回提示`);
  }

  // 6.3 压缩后重注入路径同样被拦：compaction 事件后仍不注入
  const before = agentMessages.length;
  handlers.get('session/event')({ id: agent.session.id, header: { cwd: workspace } }, { type: 'compaction/end', data: {} });
  const after = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 1, step: 1 }, async () => ({ messages }));
  const leaked = after.messages.filter((m) => ['feiyu-memory', 'feiyu-memory-recall'].includes(m?.source?.kind));
  assert.equal(leaked.length, 0, '压缩后重注入也不得向非授权渠道发送私人记忆');
  assert.equal(agentMessages.length, before, '不应有任何新的插件消息进入会话');
});

test('7) 同一会话跨供应商切换：已有私人上下文时阻止继续发送', async (t) => {
  const { handlers, agents, workspace } = await setup(t);
  const privateEvents = [
    { type: 'user/message', data: { source: { kind: 'feiyu-memory' }, message: { content: 'snapshot' } } },
  ];
  const { agent } = makeAgent({ workspace, selection: ALIYUN, events: privateEvents });
  agents.set(agent.session.id, agent);
  assert.equal(historyHasPrivateContext(privateEvents), true, '应识别历史里的私人快照');

  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }];
  const decision = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 2, step: 0 }, async () => ({ messages }));
  assert.equal(decision.kind, 'reject', '含私人历史的会话必须被阻止向未授权渠道发送');

  // 切回授权渠道后恢复正常
  const back = await onPreStep({ agent, messages, modelSelection: ALLOWED, turn: 2, step: 1 }, async () => ({ messages }));
  assert.notEqual(back.kind, 'reject');
});

test('8) 渠道无法识别 → 安全拒绝（工具与注入都不放行）', async (t) => {
  const { handlers, agents, workspace, tools } = await setup(t);
  const { agent } = makeAgent({ workspace });
  agent.model = { current: () => undefined };
  agent.modelSelection = undefined;
  agents.set(agent.session.id, agent);
  assert.equal(chatVerdict(null).allowed, false);
  assert.equal(chatVerdict({}).reason, 'channel-unknown');

  const out = await tools.get('memory_search').execute({ query: '薄荷' }, { agent });
  assert.equal(out, CHANNEL_NOTICE, '无法确认渠道时必须拒绝返回私人正文');

  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '薄荷' }], source: { kind: 'user' } }];
  const decision = await onPreStep({ agent, messages, turn: 3, step: 0 }, async () => ({ messages }));
  const privateOnes = decision.messages.filter((m) => ['feiyu-memory', 'feiyu-memory-recall'].includes(m?.source?.kind));
  assert.equal(privateOnes.length, 0, '渠道无法确认时不得注入');
});

test('9) 其他工作区不受影响：不拦截、不注入、不提示', async (t) => {
  const { handlers, agents, dir, tools } = await setup(t);
  const other = path.join(dir, '别的项目');
  await mkdir(other, { recursive: true });
  const { agent } = makeAgent({ workspace: other, selection: ALIYUN, id: 'session-other-1' });
  agents.set(agent.session.id, agent);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '普通聊天' }], source: { kind: 'user' } }];
  const decision = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 1, step: 0 }, async () => ({ messages }));
  assert.notEqual(decision.kind, 'reject', '其他工作区不得被拦截');
  assert.equal(decision.messages.length, messages.length, '其他工作区不得被塞入任何记忆或提示');
  await assert.rejects(
    () => tools.get('memory_search').execute({ query: '薄荷' }, { agent }),
    /当前工作区|私人工作区|隔离|不可用|not|拒绝/i,
    '其他工作区工具仍按原隔离规则拒绝',
  );
});

test('11) 重新加载与配置 Ref 兼容：两次 apply 后门禁仍生效', async (t) => {
  const dir = await makeDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const raw = { privateWorkspace: workspace, memoryDir, globalMemoryDir: path.join(dir, 'global'), curatorEnabled: false, dreamingEnabled: false };
  const withRefs = (values) => {
    const out = { ...values };
    for (const key of VOLATILE_KEYS) if (out[key] !== undefined) out[key] = { get: () => out[key] };
    return out;
  };
  const first = fakeContext(new Map());
  await apply(first.ctx, withRefs(raw));
  assert.equal(first.tools.size, 20);
  const agent = makeAgent({ workspace, selection: ALIYUN }).agent;
  const gated = await first.tools.get('memory_search').execute({ query: 'x' }, { agent });
  assert.equal(gated, CHANNEL_NOTICE, '重新加载前后都必须按渠道门禁');

  const second = fakeContext(new Map());
  await apply(second.ctx, withRefs(raw));
  assert.equal(second.tools.size, 20, '第二次加载仍注册 20 个工具');
  const allowed = makeAgent({ workspace, selection: ALLOWED }).agent;
  const ok = await second.tools.get('memory_search').execute({ query: 'x' }, { agent: allowed });
  assert.notEqual(ok, CHANNEL_NOTICE, '授权渠道在重载后仍可检索');
});

test('补充：私人事件识别覆盖快照/召回/工具结果，不把渠道提示当私人内容', () => {
  assert.equal(isPrivateEvent({ type: 'user/message', data: { source: { kind: 'feiyu-memory' } } }), true);
  assert.equal(isPrivateEvent({ type: 'user/message', data: { source: { kind: 'feiyu-memory-recall' } } }), true);
  assert.equal(isPrivateEvent({ type: 'tool/result', data: { name: 'memory_search' } }), true);
  assert.equal(isPrivateEvent({ type: 'user/message', data: { source: { kind: 'feiyu-channel-notice' } } }), false);
});
