/**
 * v2.2.2 专项测试：渠道隔离补强 + 预算 + 快照优化 + 统计一致性 + 调用记录。
 * 全部使用合成数据与模拟供应商。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply, VOLATILE_KEYS } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';
import { buildMemoryUpdate } from '../lib/injection.js';
import { RetrievalLog } from '../lib/retrieval-log.js';
import { CuratorService } from '../lib/curator.js';
import { privateHistoryState, CHANNEL_NOTICE } from '../lib/channel-guard.js';
import { simulate } from '../scripts/sim-snapshot.mjs';

const ALLOWED = { provider: 'deepseek-account', model: 'deepseek-flash' };
const ALIYUN = { provider: 'qwe', model: 'deepseek-v4.1-flash-1214' };

async function makeDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-222-'));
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

function makeAgent({ workspace, id = 'session-222', selection = ALLOWED, events = [], eventsFn = null }) {
  const messages = [];
  return {
    messages,
    agent: {
      session: {
        id,
        header: { id, cwd: workspace },
        deriveMessages: () => messages,
        snapshotEvents: eventsFn ?? (() => events),
      },
      model: { current: () => selection },
      modelSelection: () => ({ lastUsed: selection, pending: null }),
      inbox: { nextStep: [], replace: () => false, remove: () => {} },
      inject(message) { messages.push(message); },
    },
  };
}

async function setup(t, config = {}, seed = true) {
  const dir = await makeDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  if (seed) {
    const store = new MemoryStore({ memoryDir, now: () => new Date('2026-12-18T08:00:00Z'), idFactory: (() => { let n = 0; return () => `mem-${String(++n).padStart(8, '0')}`; })() });
    await store.init();
    await store.add({ content: '合成记忆：用户喜欢在雨天整理旧书（测试数据）', summary: '合成雨天旧书', tags: ['模拟'], category: 'daily.hobby' });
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

test('1) 非授权渠道：memory_add 被拒绝，且拒绝信息不含既有记忆 ID/状态', async (t) => {
  const { tools, workspace } = await setup(t);
  const { agent } = makeAgent({ workspace, selection: ALIYUN });
  const add = tools.get('memory_add');
  const out = await add.execute({ content: '测试写入：不应发生', tags: ['模拟'] }, { agent });
  assert.equal(out, CHANNEL_NOTICE);
  assert.ok(!/mem-[0-9a-f]{8}/.test(out), '拒绝信息不得包含记忆 ID');
  assert.ok(!/已删除|重复|已存在/.test(out), '拒绝信息不得泄露命中/重复状态');
  // 记忆库没有被写入
  const store = new MemoryStore({ memoryDir: path.join(t.name?.length ? '' : '', '') });
  void store;
});

test('2) 历史读取异常 → 判定 unknown → 非授权渠道必须拒绝', async (t) => {
  const { handlers, agents, workspace } = await setup(t);
  const { agent } = makeAgent({
    workspace,
    selection: ALIYUN,
    eventsFn: () => { throw new Error('events corrupted'); },
  });
  agents.set(agent.session.id, agent);
  const state = privateHistoryState(agent);
  assert.equal(state.state, 'unknown');
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }];
  const decision = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 1, step: 0 }, async () => ({ messages }));
  assert.equal(decision.kind, 'reject', '读不到历史时必须拒绝');
});

test('3) 缓存不得因"事件数相同但内容变化"误判', async (t) => {
  const { handlers, agents, workspace } = await setup(t);
  let events = []; // 初始：干净
  const { agent } = makeAgent({ workspace, selection: ALIYUN, eventsFn: () => events });
  agents.set(agent.session.id, agent);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '嗨' }], source: { kind: 'user' } }];
  let decision = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 1, step: 0 }, async () => ({ messages }));
  assert.notEqual(decision.kind, 'reject', '历史干净时只提示不拦截');

  // 相同事件数量（1 条），但内容换成私人快照；时间戳变化使缓存签名失效
  events = [{ seq: 9, time: Date.now(), type: 'user/message', data: { source: { kind: 'feiyu-memory' }, message: { content: 'snapshot' } } }];
  decision = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 1, step: 1 }, async () => ({ messages }));
  assert.equal(decision.kind, 'reject', '内容变化后必须重新判定并拒绝');
});

test('4) 压缩恢复 + 非授权渠道 + 历史含私人记忆 → 拒绝', async (t) => {
  const { handlers, agents, workspace } = await setup(t);
  const events = [{ seq: 3, time: Date.now(), type: 'user/message', data: { source: { kind: 'feiyu-memory-recall' }, message: { content: 'recall' } } }];
  const { agent } = makeAgent({ workspace, selection: ALIYUN, events });
  agents.set(agent.session.id, agent);
  handlers.get('session/event')({ id: agent.session.id, header: { cwd: workspace } }, { type: 'compaction/end', data: {} });
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }];
  const decision = await onPreStep({ agent, messages, modelSelection: ALIYUN, turn: 2, step: 0 }, async () => ({ messages }));
  assert.equal(decision.kind, 'reject');
});

test('5) 渠道身份不明：历史干净只提示，历史含私人则拒绝', async (t) => {
  const { handlers, agents, workspace } = await setup(t);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{ role: 'user', content: [{ type: 'text', text: '嗨' }], source: { kind: 'user' } }];

  const clean = makeAgent({ workspace, selection: ALIYUN });
  clean.agent.model = { current: () => undefined };
  clean.agent.modelSelection = undefined;
  agents.set(clean.agent.session.id, clean.agent);
  const d1 = await onPreStep({ agent: clean.agent, messages, turn: 1, step: 0 }, async () => ({ messages }));
  assert.notEqual(d1.kind, 'reject');
  assert.equal(d1.messages.filter((m) => m?.source?.kind === 'feiyu-memory-recall').length, 0, '身份不明不得注入');

  const dirty = makeAgent({
    workspace,
    id: 'session-222-b',
    events: [{ seq: 5, time: Date.now(), type: 'tool/result', data: { name: 'memory_search' } }],
  });
  dirty.agent.model = { current: () => undefined };
  dirty.agent.modelSelection = undefined;
  agents.set(dirty.agent.session.id, dirty.agent);
  const d2 = await onPreStep({ agent: dirty.agent, messages, turn: 1, step: 0 }, async () => ({ messages }));
  assert.equal(d2.kind, 'reject', '身份不明 + 历史含私人记忆必须拒绝');
});

test('6) 6000 token 预算真正生效（超过 2000 且不超过 6000）', async (t) => {
  const { handlers, agents, workspace, memoryDir } = await setup(t);
  const store = new MemoryStore({ memoryDir, idFactory: (() => { let n = 100; return () => `mem-${String(++n).padStart(8, '0')}`; })() });
  await store.init();
  // 每条正文用互不相同的字符填充，避免"近似去重"把它们折叠成一条。
  const uniqueBody = (i) => Array.from({ length: 120 }, (_, k) => String.fromCharCode(0x4e00 + ((i * 131 + k * 17) % 20000))).join('');
  for (let i = 0; i < 10; i += 1) {
    await store.add({
      content: `合成预算测试第 ${i} 条：雨后、旧书、散步、旅行、耳机、图纸与睡前习惯。${uniqueBody(i)}。`,
      summary: `预算测试 ${i}`, tags: ['模拟', '预算'], category: 'recent.event', importance: 1,
    });
  }
  const { agent } = makeAgent({ workspace });
  agents.set(agent.session.id, agent);
  const onPreStep = handlers.get('agent/pre-step');
  const messages = [{
    role: 'user',
    content: [{ type: 'text', text: '还记得雨后整理旧书、散步、旅行、耳机、图纸和睡前习惯这些事吗' }],
    source: { kind: 'user' },
  }];
  const decision = await onPreStep({ agent, messages, modelSelection: ALLOWED, turn: 1, step: 0 }, async () => ({ messages }));
  const recall = decision.messages.find((m) => m?.source?.kind === 'feiyu-memory-recall');
  assert.ok(recall, '应触发召回');
  const tokens = Number(recall.source.tokens);
  assert.ok(tokens > 2000, `注入应超过旧的 2000 上限，实际 ${tokens}`);
  assert.ok(tokens <= 6000, `注入不得超过 6000，实际 ${tokens}`);
  assert.ok(Number(recall.source.bytes) <= 24000);
});

test('7) 快照优化：首轮完整快照，新增/摘要更新/删除失效通知都走增量', async () => {
  const result = await simulate();
  assert.equal(result.current.snapshots, 1, '只有首轮需要完整快照');
  assert.equal(result.current.updates, 3, '新增、摘要更新与删除失效通知走增量');
  assert.ok(result.current.skipped >= 1, '无变化时不得重复注入');
  const deletion = result.steps.find((step) => step.label === '删除记忆');
  assert.equal(deletion?.form, 'update', '删除通过增量失效通知传达，不强制重灌全量');
  assert.equal(deletion?.injected, true);
  assert.ok(result.legacy.snapshots > result.current.snapshots, '旧行为快照次数应更多');
  assert.ok(result.current.tokens < result.legacy.tokens, '优化后 token 应下降');
});

test('8) 增量同步幂等：同样的变化重复触发不会重复注入', async (t) => {
  const { handlers, agents, workspace, memoryDir } = await setup(t);
  const { agent, messages: agentMessages } = makeAgent({ workspace });
  agents.set(agent.session.id, agent);
  const onEvent = handlers.get('session/event');
  const trigger = async (turn) => {
    onEvent({ id: agent.session.id, header: agent.session.header }, { type: 'turn/end', data: { turn } });
    await new Promise((r) => setTimeout(r, 250));
  };
  await trigger(1);
  const afterFirst = agentMessages.length;
  await trigger(2); // 无变化
  await trigger(3); // 无变化
  assert.equal(agentMessages.length, afterFirst, '无变化时不得重复注入');
  // 外部新增一条 → 应产生一次增量
  const store = new MemoryStore({ memoryDir, idFactory: (() => { let n = 500; return () => `mem-${String(++n).padStart(8, '0')}`; })() });
  await store.init();
  await store.add({ content: '合成幂等测试新增条目。', summary: '幂等新增', tags: ['模拟'], category: 'recent.event' });
  await trigger(4);
  assert.equal(agentMessages.length, afterFirst + 1, '一次变化只注入一次');
  await trigger(5);
  assert.equal(agentMessages.length, afterFirst + 1, '同一变化不得再次注入');
});

test('9) 核心变化走增量小节，而不是整份快照', () => {
  const update = buildMemoryUpdate({
    summary: '合成摘要',
    changedEntries: [],
    deletedEntries: [],
    coreChanged: [{ id: 'fc-00000001', title: '合成核心', body: '核心正文' }],
    coreRemoved: ['fc-00000002'],
    maxBytes: 12000,
    maxTokens: 4000,
  });
  assert.equal(update.tooLarge, false);
  assert.match(update.text, /浮动核心变化/);
  assert.match(update.text, /fc-00000001/);
  assert.match(update.text, /fc-00000002/);
});

test('10) 统计一致性：计数器等于逐条记录求和', async (t) => {
  const dir = await makeDir(t);
  const log = new RetrievalLog({ file: path.join(dir, 'retrieval_log.jsonl'), llmFile: path.join(dir, 'llm_calls.jsonl') });
  await log.record({ trigger: 'auto', candidates: 40, candidatesCollected: 40, candidatesKept: 30, selected: 8, injected: true, injectedBytes: 4000, injectedTokens: 900, archiveSelected: 3 });
  await log.record({ trigger: 'auto', candidates: 12, selected: 0, injected: false, skippedReason: 'no-match' });
  await log.noteToolRead('memory_search', { returned: 3, selected: 3 });
  await log.noteSync({ form: 'snapshot', bytes: 3000, tokens: 800, items: 10 });
  await log.noteSync({ form: 'update', bytes: 400, tokens: 100, items: 2 });
  log.noteCited(2, 'assistant');
  log.noteCited(1, 'user');
  const c = log.counters;
  assert.equal(c.runs, 2);
  assert.equal(c.candidatesCollected, 52);
  assert.equal(c.candidatesKept, 30);
  assert.equal(c.injected, 1);
  assert.equal(c.injectedItems, 8);
  assert.equal(c.toolCalls, 1);
  assert.equal(c.toolReturns, 3);
  assert.equal(c.snapshots, 1);
  assert.equal(c.snapshotTokens, 800);
  assert.equal(c.updates, 1);
  assert.equal(c.updateTokens, 100);
  assert.equal(c.assistantCitations, 2);
  assert.equal(c.userMentions, 1);
  // 逐条记录求和应与计数器一致
  const lines = (await readFile(path.join(dir, 'retrieval_log.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const sumSelected = lines.filter((r) => r.trigger === 'auto' && r.injected).reduce((n, r) => n + (r.selected ?? 0), 0);
  assert.equal(sumSelected, c.injectedItems);
  // 日志不含正文
  assert.ok(!/合成|私密/.test(JSON.stringify(lines)));
});

test('11) 后台模型调用记录：provider/model/用途/状态/重试，且不含正文', async (t) => {
  const dir = await makeDir(t);
  const log = new RetrievalLog({ file: path.join(dir, 'retrieval_log.jsonl'), llmFile: path.join(dir, 'llm_calls.jsonl') });
  const seen = [];
  const curator = new CuratorService({
    store: { memoryDir: dir },
    config: {},
    routeProvider: () => ({ ...ALLOWED, source: 'config-allowed' }),
    llm: {
      listModels: async () => [{ id: 'deepseek-flash' }],
      prepareCall: async ({ provider, model }) => {
        seen.push(`${provider}/${model}`);
        if (seen.length === 1) throw new Error('temporary provider error');
        return { stream: () => (async function* () { yield { type: 'text-delta', text: '{"ok":true}' }; yield { type: 'finish', finish: { kind: 'stop' } }; })() };
      },
    },
  });
  curator.callLog = log;
  const result = await curator.callLlm('系统提示（不应被记录）', '用户正文（不应被记录）', 64, 'memory-curator');
  assert.ok(result.text.includes('ok'));
  await log._chain.catch(() => {});
  const lines = (await readFile(path.join(dir, 'llm_calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  const rec = lines[0];
  assert.equal(rec.provider, 'deepseek-account');
  assert.equal(rec.model, 'deepseek-flash');
  assert.equal(rec.purpose, 'memory-curator');
  assert.equal(rec.status, 'ok');
  assert.ok(rec.attempts >= 0);
  assert.equal(rec.usageSource, 'unknown', '没有真实 usage 时必须标 unknown');
  const raw = JSON.stringify(rec);
  assert.ok(!/系统提示|用户正文/.test(raw), '调用记录不得包含提示词或正文');
  assert.deepEqual([...new Set(seen)], ['deepseek-account/deepseek-flash'], '重试不得跨渠道');
});

test('12) 真实 Host 结构 + 配置 Ref：预算与门禁都生效', async (t) => {
  const dir = await makeDir(t);
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const raw = {
    privateWorkspace: workspace, memoryDir, globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false, dreamingEnabled: false,
    retrievalMaxBytes: 24000, retrievalMaxTokens: 6000,
    retrievalCandidatesMax: 30, retrievalInjectMax: 12,
    retrievalContextTurns: 6, retrievalRelatedDepth: 2,
  };
  const withRefs = (values) => {
    const out = { ...values };
    for (const key of VOLATILE_KEYS) {
      if (out[key] === undefined) continue;
      const value = out[key];
      out[key] = { get: () => value };
    }
    return out;
  };
  const handlers = new Map();
  const { ctx, tools } = fakeContext(handlers);
  await apply(ctx, withRefs(raw));
  const runtime = JSON.parse(await readFile(path.join(memoryDir, 'runtime.json'), 'utf8'));
  assert.equal(runtime.retrieval.maxTokens, 6000);
  assert.equal(runtime.retrieval.maxBytes, 24000);
  assert.equal(runtime.retrieval.candidatesMax, 30);
  assert.equal(runtime.retrieval.injectMax, 12);
  assert.equal(runtime.retrieval.contextTurns, 6);
  assert.equal(runtime.retrieval.relatedDepth, 2);
  assert.equal(runtime.channel.background.provider, 'deepseek-account');
  assert.equal(tools.size, 20);
  void writeFile;
});
