import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { MemoryStore } from '../lib/store.js';
import { buildAssistedVectorQuery } from '../lib/assisted-retrieval.js';
import { resolveAssistedMemoryRoute, resolveMemoryRoute } from '../lib/channel-guard.js';

const FIXED_DATE = () => new Date('2026-12-19T00:00:00.000Z');
const ACCOUNT_SELECTION = { provider: 'deepseek-account', model: 'deepseek-flash' };

function sequenceIds() {
  let n = 0;
  return () => `mem-${String(++n).padStart(8, '0')}`;
}

function userMessage(text, kind = 'user') {
  return { id: `u-${Math.random()}`, role: 'user', content: [{ type: 'text', text }], source: { kind } };
}

function selection(ids, need = true) {
  return JSON.stringify({
    need_memory: need,
    selected: ids.map((id) => ({ id, link_type: 'direct', confidence: 0.9 })),
  });
}

function streamReply(text, usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 }) {
  return (async function* stream() {
    yield { type: 'text-delta', text };
    yield { type: 'finish', finish: { kind: 'stop', usage } };
  })();
}

function pausedStream(signal) {
  return (async function* stream() {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    await new Promise((_, reject) => {
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    yield { type: 'text-delta', text: selection([], false) };
    yield { type: 'finish', finish: { kind: 'stop', usage: {} } };
  })();
}

function makeAgent(sessionId, workspace) {
  return {
    session: {
      id: sessionId,
      header: { id: sessionId, cwd: workspace },
      snapshotEvents: () => [],
      deriveMessages: () => [],
    },
    model: { current: () => ACCOUNT_SELECTION },
    inbox: { nextStep: [], replace: () => false, remove: () => {} },
    inject() {},
  };
}

async function waitForAssistedLog(file, predicate = () => true, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await readFile(file, 'utf8').catch(() => '');
    for (const line of text.split('\n').filter(Boolean)) {
      try {
        const record = JSON.parse(line);
        if (predicate(record)) return record;
      } catch { /* 尾部可能尚未写完 */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等待 assisted_log 超时');
}

async function makeStore(memoryDir) {
  const store = new MemoryStore({ memoryDir, now: FIXED_DATE, idFactory: sequenceIds() });
  await store.init();
  return store;
}

async function setup(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-2c3-'));
  const workspace = path.join(dir, '阿澈');
  await mkdir(workspace, { recursive: true });
  const memoryDir = path.join(dir, 'memories');
  const ids = {};
  const seedStore = await makeStore(memoryDir);
  for (const item of options.seed ?? []) {
    const { name, ...entry } = item;
    const added = await seedStore.add({ createdAt: '2026-12-19T00:00:00.000Z', ...entry });
    if (name) ids[name] = added.id;
  }
  if (options.beforeApply) await options.beforeApply({ store: seedStore, ids, memoryDir });
  await seedStore.close().catch(() => {});

  const effects = [];
  const handlers = new Map();
  const agents = new Map();
  const calls = [];
  const llm = {
    async prepareCall(config, signal) {
      return {
        config,
        stream(opts) {
          calls.push({ config, opts, signal });
          const handler = options.llmHandler ?? (() => streamReply(selection([], false)));
          return handler({ config, opts, signal, index: calls.length - 1, calls });
        },
      };
    },
    async listModels() { return [{ id: 'deepseek-flash' }]; },
    async generate() { throw new Error('not used'); },
  };
  const registry = { list: () => [...agents.values()], roots: () => [...agents.values()], get: (id) => agents.get(id) };
  const ctx = {
    logger: { warn() {} },
    tools: { register() { return () => {}; } },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event); },
    effect(factory) {
      let disposer;
      try { disposer = factory(); } catch { disposer = undefined; }
      if (typeof disposer === 'function') effects.push(disposer);
      return disposer;
    },
    get(name) {
      if (name === 'agents') return registry;
      if (name === 'llm') return llm;
      return undefined;
    },
    inject(deps, callback) {
      if (deps.includes('tools')) callback(ctx);
    },
  };
  await apply(ctx, {
    privateWorkspace: workspace,
    memoryDir,
    globalMemoryDir: path.join(dir, 'global'),
    curatorEnabled: false,
    dreamingEnabled: false,
    deepEnabled: false,
    retrievalEnabled: true,
    retrievalRecallTimeoutMs: 3000,
    embeddingEnabled: false,
    ...(options.config ?? {}),
  });
  const agent = options.agent ?? makeAgent('session-a', workspace);
  agents.set(agent.session.id, agent);
  const preStep = async (targetAgent, messages, meta = {}) => {
    const controller = meta.controller ?? new AbortController();
    const selectionValue = meta.modelSelection ?? ACCOUNT_SELECTION;
    const next = async () => ({ kind: 'enter', messages });
    return handlers.get('agent/pre-step')({
      agent: targetAgent,
      messages,
      modelSelection: selectionValue,
      signal: controller.signal,
      turn: meta.turn,
      step: meta.step,
    }, next);
  };
  t.after(async () => {
    for (const disposer of effects.reverse()) {
      try { await disposer(); } catch { /* ignore */ }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  });
  return {
    dir, workspace, memoryDir, handlers, agents, calls, ids, agent, preStep, llm,
    makeAgent: (id) => makeAgent(id, workspace),
    assistedLogFile: path.join(memoryDir, 'assisted_log.jsonl'),
  };
}

const recallMessages = (decision) => (decision?.messages ?? []).filter((message) => message?.source?.kind === 'feiyu-memory-recall');

const baseSeed = [
  { name: 'mint', content: '用户种了一盆薄荷，长得很旺，香气清新，喜欢晒太阳', summary: '薄荷盆栽', tags: ['植物'], category: 'daily.hobby' },
  { name: 'mint-sun', content: '用户窗台的薄荷喜欢晒太阳，叶子长得很密', summary: '薄荷晒太阳', tags: ['植物'], category: 'daily.hobby' },
];

test('2C-3 实际接线：v2 提示词、官方 API 路由、候选筛选与真实事件链注入生效', async (t) => {
  const setupResult = await setup(t, {
    seed: baseSeed,
    config: {
      assistedEnabled: true,
      assistedTriggerMode: 'always',
      assistedShadow: false,
      assistedProvider: 'deepseek-official',
      assistedModel: 'deepseek-flash',
      assistedReasoningEffort: 'off',
      assistedPoolMax: 12,
      assistedMaxSelect: 12,
      assistedMaxOutputTokens: 1024,
      assistedTimeoutMs: 5000,
    },
    llmHandler: () => streamReply(selection(['mem-00000001'])),
  });
  const { agent, preStep, calls, memoryDir } = setupResult;
  const decision = await preStep(agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  const recalled = recallMessages(decision);
  assert.equal(recalled.length, 1, '辅助筛选结果应进入真实自动召回消息');
  assert.match(recalled[0].content[0].text, /长得很旺/);
  assert.doesNotMatch(recalled[0].content[0].text, /叶子长得很密/);
  assert.equal(calls.length, 1);
  const { opts } = calls[0];
  assert.equal(opts.provider, 'deepseek-official');
  assert.equal(opts.model, 'deepseek-flash');
  assert.equal(opts.maxTokens, 1024);
  assert.equal(opts.reasoningEffort, 'off');
  assert.equal(opts.purpose, 'memory-rerank');
  assert.match(opts.system, /记忆检索筛选器/, '实际发送的是 memory-rerank-v2 提示词');
  const prompt = JSON.parse(opts.messages[0].content[0].text);
  assert.equal(prompt.prompt_version, 'memory-rerank-v2');
  assert.equal(prompt.candidates.length, 2);

  const llmLog = await readFile(path.join(memoryDir, 'llm_calls.jsonl'), 'utf8');
  assert.match(llmLog, /"purpose":"memory-rerank"/);
  assert.match(llmLog, /"provider":"deepseek-official"/);
  const assistedRecord = await waitForAssistedLog(setupResult.assistedLogFile, (record) => record.mode === 'actual');
  assert.equal(assistedRecord.decision, 'assisted');
  assert.equal(assistedRecord.provider, 'deepseek-official');
  assert.equal(assistedRecord.model, 'deepseek-flash');
  assert.equal(assistedRecord.reasoningEffort, 'off');
  assert.equal(assistedRecord.llmCalled, true);
  assert.equal(assistedRecord.inputTokens, 10);
  assert.equal(assistedRecord.outputTokens, 5);
  assert.equal(assistedRecord.oldCount, 2);
  assert.equal(assistedRecord.newCount, 1);
  assert.equal(assistedRecord.removed, 1);
  assert.equal(assistedRecord.injected, true);
  assert.equal(assistedRecord.sessionRef.length, 16);

  // 同一个用户回合重复 pre-step 不再调用；工具续步（step>1）不调用。
  await preStep(agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  assert.equal(calls.length, 1, '同一用户回合不得再次调用模型');
  await preStep(agent, [
    userMessage('薄荷喜欢晒太阳吗'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'memory_search' }] },
    { role: 'tool', content: [{ type: 'tool-result', text: 'ok' }] },
  ], { turn: 2, step: 2 });
  assert.equal(calls.length, 1, '工具 step 不得调用辅助检索');

  // 下一有效用户回合可调用一次。
  await preStep(agent, [userMessage('薄荷晒太阳的习惯是什么')], { turn: 3, step: 1 });
  assert.equal(calls.length, 2, '新的有效用户回合允许调用一次');
});

test('2C-3 shadow：不改变实际注入，独立匿名记录差异、Token 与耗时', async (t) => {
  const baseline = await setup(t, { seed: baseSeed, config: { assistedEnabled: false } });
  const baseDecision = await baseline.preStep(baseline.agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  const baseRecall = recallMessages(baseDecision);
  assert.equal(baseRecall.length, 1);
  assert.match(baseRecall[0].content[0].text, /叶子长得很密/);

  const shadow = await setup(t, {
    seed: baseSeed,
    config: {
      assistedEnabled: true,
      assistedShadow: true,
      assistedTriggerMode: 'always',
      assistedProvider: 'deepseek-official',
      assistedModel: 'deepseek-flash',
      assistedReasoningEffort: 'off',
    },
    llmHandler: () => streamReply(selection(['mem-00000001'])),
  });
  const shadowDecision = await shadow.preStep(shadow.agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  const shadowRecall = recallMessages(shadowDecision);
  assert.equal(shadowRecall.length, 1);
  assert.equal(shadowRecall[0].content[0].text, baseRecall[0].content[0].text, 'shadow 不得改变实际聊天注入结果');
  assert.equal(shadow.calls.length, 1, 'shadow 仍执行真实选择供对比');

  const record = await waitForAssistedLog(shadow.assistedLogFile, (item) => item.mode === 'shadow');
  assert.equal(record.decision, 'assisted');
  assert.equal(record.injected, false);
  assert.equal(record.llmCalled, true);
  assert.equal(record.oldCount, 2);
  assert.equal(record.newCount, 1);
  assert.equal(record.changed, true);
  assert.equal(typeof record.durationMs, 'number');
  assert.equal(record.inputTokens, 10);
  assert.equal(record.outputTokens, 5);
  const llmLog = await readFile(path.join(shadow.memoryDir, 'llm_calls.jsonl'), 'utf8').catch(() => '');
  assert.equal(llmLog.trim(), '', 'shadow 调用不写正式 llm_calls / LLM 统计');
});

test('2C-3 跨会话隔离：不同 session 的相同回合独立去重', async (t) => {
  const setupResult = await setup(t, {
    seed: baseSeed,
    config: { assistedEnabled: true, assistedTriggerMode: 'always', assistedProvider: 'deepseek-official' },
    llmHandler: () => streamReply(selection(['mem-00000001'])),
  });
  const agentB = setupResult.makeAgent('session-b');
  setupResult.agents.set(agentB.session.id, agentB);
  await setupResult.preStep(setupResult.agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  await setupResult.preStep(agentB, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  assert.equal(setupResult.calls.length, 2, '不同会话不得共享去重键');
});

test('2C-3 取消：调用中取消不注入，并记录 aborted', async (t) => {
  const setupResult = await setup(t, {
    seed: baseSeed,
    config: { assistedEnabled: true, assistedTriggerMode: 'always', assistedProvider: 'deepseek-official', assistedTimeoutMs: 5000 },
    llmHandler: ({ signal }) => pausedStream(signal),
  });
  const controller = new AbortController();
  const pending = setupResult.preStep(setupResult.agent, [userMessage('薄荷盆栽最近怎么样')], {
    turn: 1, step: 1, controller,
  });
  const deadline = Date.now() + 1000;
  while (setupResult.calls.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(setupResult.calls.length, 1);
  controller.abort(new Error('user-cancel'));
  const decision = await pending;
  assert.equal(recallMessages(decision).length, 0, '取消后不得注入辅助结果');
  const record = await waitForAssistedLog(setupResult.assistedLogFile, (item) => item.mode === 'actual');
  assert.equal(record.decision, 'stale');
  assert.equal(record.reason, 'aborted');
});

test('2C-3 超时：真实调用超时后回退经重校验的本地结果', async (t) => {
  const setupResult = await setup(t, {
    seed: baseSeed,
    config: {
      assistedEnabled: true,
      assistedTriggerMode: 'always',
      assistedProvider: 'deepseek-official',
      assistedTimeoutMs: 120,
      assistedBreakerThreshold: 10,
    },
    llmHandler: ({ signal }) => pausedStream(signal),
  });
  const decision = await setupResult.preStep(setupResult.agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  const recalled = recallMessages(decision);
  assert.equal(setupResult.calls.length, 1);
  assert.equal(recalled.length, 1, '超时且回合有效时允许重校验后的本地回退');
  assert.match(recalled[0].content[0].text, /长得很旺|叶子长得很密/);
  const record = await waitForAssistedLog(setupResult.assistedLogFile, (item) => item.mode === 'actual');
  assert.equal(record.decision, 'fallback');
  assert.equal(record.reason, 'timeout-fallback-local');
  assert.equal(record.llmCalled, true);
});

test('2C-3 候选池：遗忘与过期条目不会进入模型提示词', async (t) => {
  let ids;
  const setupResult = await setup(t, {
    seed: [
      { name: 'good', content: '雨天旧书让用户安静下来', summary: '雨天旧书' },
      { name: 'forgotten', content: '雨天旧书下的秘密已经被遗忘', summary: '雨天旧书秘密' },
      { name: 'expired', content: '雨天旧书旧票已经过期', summary: '雨天旧书旧票', validity: 'expired' },
    ],
    beforeApply: async ({ store, ids: seededIds }) => {
      ids = seededIds;
      await store.forget(seededIds.forgotten, 'test-forget');
    },
    config: { assistedEnabled: true, assistedTriggerMode: 'always', assistedProvider: 'deepseek-official' },
    llmHandler: () => streamReply(selection([ids?.good ?? 'mem-00000001'])),
  });
  const decision = await setupResult.preStep(setupResult.agent, [userMessage('雨天旧书')], { turn: 1, step: 1 });
  const prompt = JSON.parse(setupResult.calls[0].opts.messages[0].content[0].text);
  const candidateIds = prompt.candidates.map((item) => item.id);
  assert.ok(candidateIds.includes(ids.good));
  assert.ok(!candidateIds.includes(ids.forgotten), '遗忘条目不得进入候选池');
  assert.ok(!candidateIds.includes(ids.expired), '过期条目不得进入候选池');
  assert.equal(recallMessages(decision).length, 1);
});

test('2C-3 最终重校验：模型选择后条目被遗忘/过期时丢弃且不注入', async (t) => {
  let setupResult;
  setupResult = await setup(t, {
    seed: [
      { name: 'a', content: '雨天旧书让用户安静下来', summary: '雨天旧书' },
      { name: 'b', content: '雨天旧书的旧约定', summary: '雨天旧书旧约定' },
    ],
    config: { assistedEnabled: true, assistedTriggerMode: 'always', assistedProvider: 'deepseek-official' },
    llmHandler: () => (async function* mutateThenReply() {
      const mut = await makeStore(setupResult.memoryDir);
      await mut.forget(setupResult.ids.a, 'post-selection-forget');
      await mut.update(setupResult.ids.b, { validity: 'expired' });
      await mut.close().catch(() => {});
      yield { type: 'text-delta', text: selection([setupResult.ids.a, setupResult.ids.b]) };
      yield { type: 'finish', finish: { kind: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } };
    })(),
  });
  const decision = await setupResult.preStep(setupResult.agent, [userMessage('雨天旧书')], { turn: 1, step: 1 });
  assert.equal(recallMessages(decision).length, 0, '最终重校验丢弃后不得注入旧内容');
  const record = await waitForAssistedLog(setupResult.assistedLogFile, (item) => item.mode === 'actual');
  assert.equal(record.decision, 'empty');
  assert.equal(record.reason, 'revalidated-empty');
});

test('2C-3 上下文压缩：压缩后续步不重复调用模型且补回最新快照', async (t) => {
  const setupResult = await setup(t, {
    seed: baseSeed,
    config: { assistedEnabled: true, assistedTriggerMode: 'always', assistedProvider: 'deepseek-official' },
    llmHandler: () => streamReply(selection(['mem-00000001'])),
  });
  const messages = [userMessage('薄荷盆栽最近怎么样')];
  await setupResult.preStep(setupResult.agent, messages, { turn: 1, step: 1 });
  assert.equal(setupResult.calls.length, 1);
  setupResult.handlers.get('session/event')(
    { id: setupResult.agent.session.id, header: setupResult.agent.session.header },
    { type: 'compaction/end', data: { compactionId: 'c1', turn: 1 } },
  );
  const compactedMessages = [
    ...messages,
    { role: 'user', source: { kind: 'compaction' }, content: [{ type: 'text', text: '这是压缩后的上下文摘要。' }] },
  ];
  const decision = await setupResult.preStep(setupResult.agent, compactedMessages, { turn: 1, step: 2 });
  assert.equal(setupResult.calls.length, 1, '压缩续步不得重复调用辅助检索');
  assert.ok(decision.messages.some((message) => message?.source?.kind === 'feiyu-memory' && message?.source?.reason === 'post-compaction'));
});

test('2C-3 模式与空池：off/heuristic 强本地不调用，空候选不调用模型', async (t) => {
  const off = await setup(t, {
    seed: baseSeed,
    config: { assistedEnabled: true, assistedTriggerMode: 'off', assistedProvider: 'deepseek-official' },
    llmHandler: () => streamReply(selection(['mem-00000001'])),
  });
  await off.preStep(off.agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  assert.equal(off.calls.length, 0, 'triggerMode=off 不调用模型');

  const heuristic = await setup(t, {
    seed: baseSeed,
    config: { assistedEnabled: true, assistedTriggerMode: 'heuristic', assistedProvider: 'deepseek-official' },
    llmHandler: () => streamReply(selection(['mem-00000001'])),
  });
  await heuristic.preStep(heuristic.agent, [userMessage('薄荷盆栽最近怎么样')], { turn: 1, step: 1 });
  assert.equal(heuristic.calls.length, 0, '强本地结果在 heuristic 下不调用模型');

  const empty = await setup(t, {
    seed: baseSeed,
    config: { assistedEnabled: true, assistedTriggerMode: 'always', assistedProvider: 'deepseek-official' },
    llmHandler: () => streamReply(selection(['mem-00000001'])),
  });
  await empty.preStep(empty.agent, [userMessage('量子计算编译器如何实现')], { turn: 1, step: 1 });
  assert.equal(empty.calls.length, 0, '空候选池不调用模型');
});

test('2C-3 渠道白名单：辅助允许账号与官方 API，正式后台仍只用账号渠道，第三方一律 blocked', () => {
  const official = resolveAssistedMemoryRoute({ assistedProvider: 'deepseek-official', assistedModel: 'deepseek-flash', assistedReasoningEffort: 'off' });
  assert.equal(official.ok, true);
  assert.equal(official.route.provider, 'deepseek-official');
  assert.equal(official.route.reasoningEffort, 'off');

  const account = resolveAssistedMemoryRoute({ assistedProvider: 'deepseek-account', assistedModel: 'deepseek-flash', assistedReasoningEffort: 'off' });
  assert.equal(account.ok, true);
  assert.equal(account.route.provider, 'deepseek-account');

  for (const provider of ['qwe', 'pojia', 'deepseek-official']) {
    const verdict = resolveAssistedMemoryRoute({ assistedProvider: provider, assistedModel: 'deepseek-flash', assistedReasoningEffort: 'off' });
    if (provider === 'deepseek-official') assert.equal(verdict.ok, true);
    else assert.equal(verdict.ok, false, `辅助渠道不得允许 ${provider}`);
  }
  const background = resolveMemoryRoute({ memoryModelProvider: 'deepseek-official', memoryModel: 'deepseek-flash', memoryReasoningEffort: 'low' });
  assert.equal(background.ok, false, '正式后台路由白名单不得被辅助检索扩宽');
  assert.equal(background.reason, 'provider-not-allowed');
});

test('2C-3 有限上下文辅助查询：固定 primary + 最近400字符，空上下文保持 primary-only', () => {
  const context = `${'旧'.repeat(450)}最近的关键线索`;
  const result = buildAssistedVectorQuery({ primary: '那件事呢', context }, { maxContextChars: 400 });
  assert.equal(result, `那件事呢\n${context.slice(-400)}`);
  assert.equal(buildAssistedVectorQuery({ primary: '那件事呢', context: '' }), '那件事呢');
});
