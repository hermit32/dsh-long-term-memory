/**
 * 2.4.2 阶段二：长期综合触发机制。
 * - Curator 第一阶段（20 轮）只整理短期记忆，不再触发长期综合；
 * - 长期综合的唯一自动入口：私人工作区新根会话首次用户消息（agent/pre-step turn=1 & step=1）；
 * - 同一会话最多一次；无变化不调模型；并发新会话共享一次任务；失败不推进基线；
 * - Dreaming 提名持久化到 nominations 队列，由下一次综合消费（合法归档提名按需读取正文）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { CuratorService } from '../lib/curator.js';
import { callTool, fakeAgent, setupPlugin } from './v2-helpers.js';
import { makeTempDir, fixedNow, sequenceIds } from './helpers.js';

const WORKSPACE = 'C:\\memory-workspace';
const LONG_TERM_MARK = '长期记忆策展人';

function makeSession(id, turns) {
  const events = [];
  let seq = 1;
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push({ type: 'turn/start', seq: seq++, data: { turn } });
    events.push({ type: 'user/message', seq: seq++, data: { turn, content: [{ type: 'text', text: `第 ${turn} 轮：用户说他喜欢周末整理记忆。` }] } });
    events.push({ type: 'assistant/message', seq: seq++, data: { turn, message: { content: [{ type: 'text', text: '收到。' }] } } });
    events.push({ type: 'turn/end', seq: seq++, data: { turn, reason: { kind: 'completed' } } });
  }
  return { header: { id, cwd: WORKSPACE, createdAt: 1, delegationDepth: 0 }, events };
}

/** 可编程假模型：按 system 区分短期整理与长期综合，支持延迟与失败注入。 */
function makeLlm(options = {}) {
  const calls = { shortTerm: 0, longTerm: 0, inputs: [] };
  const llm = {
    async generate({ system, text, messages }) {
      const input = String(messages?.[0]?.content?.[0]?.text ?? text ?? '');
      if (String(system).includes(LONG_TERM_MARK)) {
        calls.longTerm += 1;
        calls.inputs.push(input);
        if (options.longTermGate) await options.longTermGate();
        if (options.longTermError) throw new Error(options.longTermError);
        return typeof options.longTermText === 'function' ? options.longTermText(input) : (options.longTermText ?? '# 示例长期记忆\n\n- 用户喜欢慢节奏的钢琴曲。');
      }
      calls.shortTerm += 1;
      return '{"operations":[],"needsConfirmation":[]}';
    },
  };
  return { llm, calls };
}

async function setupCurator(t, { llm, sessions = [], config = {} } = {}) {
  const dir = await makeTempDir(t);
  const store = new MemoryStore({ memoryDir: path.join(dir, 'memories'), idFactory: sequenceIds(), now: fixedNow() });
  await store.init();
  const sessionQuery = {
    async listSessions() { return sessions.map((item) => ({ header: item.header })); },
    async readSession(id) { return sessions.find((item) => item.header.id === id); },
  };
  const curator = new CuratorService({
    store,
    sessionQuery,
    llm,
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    privateWorkspace: WORKSPACE,
    config: {
      curatorEnabled: true,
      curatorBackfill: true,
      longTermMode: 'apply',
      autoSummary: true,
      curatorThresholdTurns: 20,
      curatorCooldownMs: 0,
      curatorRunsPerHour: 100,
      scopeMaxBytes: 12000,
      scopeMaxTokens: 4000,
      ...config,
    },
  });
  await curator.init();
  return { dir, store, curator, sessions };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('20 轮只做短期整理：runOnce 不再调用长期综合', async (t) => {
  const { llm, calls } = makeLlm();
  const sessions = [makeSession('session-a', 20)];
  const { curator } = await setupCurator(t, { llm, sessions });
  const result = await curator.runOnce('threshold');
  assert.equal(result.ok, true);
  assert.ok(calls.shortTerm >= 1, '应执行短期整理');
  assert.equal(calls.longTerm, 0, '短期整理不得触发长期综合');
  assert.equal(result.longTerm, undefined);
  assert.equal(curator.state.longTerm.synthesizedAt, null);
});

test('新根会话首次消息：有变化时综合一次；同会话第二次、无变化的新会话都不再调模型', async (t) => {
  const { llm, calls } = makeLlm();
  const { store, curator } = await setupCurator(t, { llm });
  await store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });

  const first = await curator.onNewRootSession('session-new-1');
  assert.equal(first.triggered, true);
  await curator._autoSynthTask;
  assert.equal(calls.longTerm, 1);
  assert.ok(curator.state.longTerm.synthesizedAt, '成功后推进基线');

  const again = await curator.onNewRootSession('session-new-1');
  assert.equal(again.triggered, false);
  assert.equal(again.reason, 'already-triggered');

  const other = await curator.onNewRootSession('session-new-2');
  assert.equal(other.triggered, true);
  await curator._autoSynthTask;
  assert.equal(calls.longTerm, 1, '无变化的新会话不调用模型（source-unchanged）');

  // 有新变化后的新会话再次综合
  await store.add({ content: '用户最近开始喜欢爵士乐。', summary: '偏好爵士', tags: ['偏好'] });
  const third = await curator.onNewRootSession('session-new-3');
  assert.equal(third.triggered, true);
  await curator._autoSynthTask;
  assert.equal(calls.longTerm, 2);
});

test('多个新会话同时出现：共享同一次任务，相同材料不重复综合', async (t) => {
  const { llm, calls } = makeLlm({ longTermGate: () => sleep(80) });
  const { store, curator } = await setupCurator(t, { llm });
  await store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  const results = await Promise.all(['s-1', 's-2', 's-3'].map((id) => curator.onNewRootSession(id)));
  assert.equal(results.filter((item) => item.triggered).length, 1, '只有一个会话真正发起任务');
  assert.ok(results.filter((item) => !item.triggered).every((item) => item.reason === 'in-flight'));
  await curator._autoSynthTask;
  assert.equal(calls.longTerm, 1);
});

test('长期综合不阻塞首轮：onNewRootSession 立即返回，模型稍后才完成', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { llm, calls } = makeLlm({ longTermGate: () => gate });
  const { store, curator } = await setupCurator(t, { llm });
  await store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  const started = Date.now();
  const trigger = await curator.onNewRootSession('session-fast');
  const elapsed = Date.now() - started;
  assert.equal(trigger.triggered, true);
  assert.ok(elapsed < 50, `触发应立即返回，实际 ${elapsed}ms`);
  // 请求在后台异步发出（先等正在运行的短期整理/扫描，再调模型），但首轮不等待它完成
  for (let i = 0; i < 40 && calls.longTerm === 0; i += 1) await sleep(10);
  assert.equal(calls.longTerm, 1, '模型请求已发出但尚未完成');
  assert.equal(curator.state.longTerm.synthesizedAt, null, '模型未完成前不推进基线');
  release();
  await curator._autoSynthTask;
  assert.ok(curator.state.longTerm.synthesizedAt);
});

test('若短期整理已到 20 轮，新会话先完成短期整理再采集材料', async (t) => {
  const { llm, calls } = makeLlm();
  const sessions = [makeSession('session-pending', 20)];
  const { curator } = await setupCurator(t, { llm, sessions });
  const trigger = await curator.onNewRootSession('session-with-backlog');
  assert.equal(trigger.triggered, true);
  await curator._autoSynthTask;
  assert.ok(calls.shortTerm >= 1, '应先完成到期的短期整理');
  assert.equal(calls.longTerm, 1);
  // 短期整理按现有分片（curatorTurnsPerSlice=8）推进，不因长期综合改变批次规则
  assert.ok(Number(curator.state.cursors['session-pending'].lastTurn) >= 8, '短期整理应推进游标');
});

test('失败不推进基线、不在同一会话重试；下一个新会话可再次尝试', async (t) => {
  const llmOptions = { longTermError: '模拟模型 500' };
  const { llm, calls } = makeLlm(llmOptions);
  const { store, curator } = await setupCurator(t, { llm });
  await store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  const before = await store.readSummary();
  await curator.onNewRootSession('s-fail');
  await curator._autoSynthTask;
  const failedCalls = calls.longTerm;
  assert.ok(failedCalls >= 1, '应至少发起一次模型请求（底层按既有重试阶梯放大）');
  assert.equal(curator.state.longTerm.synthesizedAt, null);
  assert.match(String(curator.state.longTerm.lastError), /模拟模型 500/);
  assert.equal(await store.readSummary(), before);
  // 同一会话不再重试：失败后不再有任何新的模型请求
  const again = await curator.onNewRootSession('s-fail');
  assert.equal(again.triggered, false);
  assert.equal(again.reason, 'already-triggered');
  await sleep(20);
  assert.equal(calls.longTerm, failedCalls);
  // 模型恢复后，下一个新会话重试一次并成功
  llmOptions.longTermError = null;
  await curator.onNewRootSession('s-retry');
  await curator._autoSynthTask;
  assert.ok(calls.longTerm > failedCalls);
  assert.ok(curator.state.longTerm.synthesizedAt);
});

test('关闭、自动摘要关闭、手动冻结时不自动综合', async (t) => {
  const off = makeLlm();
  const c1 = await setupCurator(t, { llm: off.llm, config: { longTermMode: 'off' } });
  await c1.store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  assert.equal((await c1.curator.onNewRootSession('s-off')).reason, 'long-term-mode-off');

  const noAuto = makeLlm();
  const c2 = await setupCurator(t, { llm: noAuto.llm, config: { autoSummary: false } });
  await c2.store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  assert.equal((await c2.curator.onNewRootSession('s-noauto')).reason, 'auto-summary-off');

  const frozen = makeLlm();
  const c3 = await setupCurator(t, { llm: frozen.llm });
  await c3.store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  await c3.store.setSummaryMode('manual');
  const trigger = await c3.curator.onNewRootSession('s-frozen');
  assert.equal(trigger.triggered, true, '触发检查本身仍发生');
  await c3.curator._autoSynthTask;
  assert.equal(frozen.calls.longTerm, 0, '冻结时不调用模型');
  assert.equal(c3.curator.state.longTerm.synthesizedAt, null);
});

test('Dreaming 提名：有提名时即使材料无变化也综合；合法归档提名按需读取正文；成功后确认，失败保留', async (t) => {
  const { llm, calls } = makeLlm({ longTermText: '# 示例长期记忆\n\n- 用户偏好慢节奏钢琴曲。\n- 重要经历：用户完成了记忆系统升级。' });
  const { store, curator } = await setupCurator(t, { llm });
  const nominated = await store.add({ content: '重要经历：用户完成了记忆系统升级，历时两周。', summary: '记忆系统升级完成', tags: ['经历'] });
  const other = await store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  // 先做一次无提名的综合建立基线
  await curator.synthesizeLongTerm('manual');
  const baselineCalls = calls.longTerm;
  assert.equal(baselineCalls, 1);

  // 简单提名适配器（模拟 DreamingService 的 listNominations/acknowledgeNominations）
  const nominations = { list: [{ id: nominated.id, why: '里程碑事件', at: '2026-12-30T00:00:00Z' }] };
  curator.nominations = {
    listNominations: () => nominations.list,
    acknowledgeNominations: async (ids) => { nominations.list = nominations.list.filter((item) => !ids.includes(item.id)); },
  };
  // 材料无变化 + 有提名 → 仍然综合；提名在生成期间转入冷库，正文仍应按需进入输入
  await store.archiveActive(nominated.id, '测试归档');
  const result = await curator.synthesizeLongTerm('new-root-session:s-nom');
  assert.equal(result.applied, true);
  assert.equal(calls.longTerm, 2);
  assert.ok(calls.inputs.at(-1).includes('记忆系统升级'), '合法归档提名的正文应进入本次输入');
  assert.equal(nominations.list.length, 0, '成功后确认提名');

  // 提名 + 模型失败 → 提名保留
  nominations.list = [{ id: other.id, why: '再次提名', at: '2026-12-30T00:00:00Z' }];
  llm.generate = async ({ system }) => {
    if (String(system).includes(LONG_TERM_MARK)) throw new Error('模拟超时');
    return '{"operations":[]}';
  };
  await assert.rejects(() => curator.synthesizeLongTerm('new-root-session:s-fail'));
  assert.equal(nominations.list.length, 1, '失败时提名保留给下一次');
});

test('失效提名（已删除 / 不存在 / 已遗忘）直接移除且不调模型', async (t) => {
  const { llm, calls } = makeLlm();
  const { store, curator } = await setupCurator(t, { llm });
  await store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  const deleted = await store.add({ content: '临时事实。', summary: '临时', tags: ['临时'] });
  await store.forget(deleted.id, '测试删除');
  // 先用当前材料做一次综合建立基线（此后材料无变化）
  await curator.synthesizeLongTerm('manual');
  assert.equal(calls.longTerm, 1);
  const acked = [];
  curator.nominations = {
    listNominations: () => [{ id: deleted.id, why: 'x' }, { id: 'mem-ffffffff', why: 'y' }],
    acknowledgeNominations: async (ids) => { acked.push(...ids); },
  };
  const result = await curator.synthesizeLongTerm('new-root-session:s-invalid');
  assert.equal(result.reason, 'source-unchanged', '无有效提名且材料无变化 → 不调模型');
  assert.equal(calls.longTerm, 1);
  assert.deepEqual(acked.sort(), ['mem-ffffffff', deleted.id].sort());
});

/* ---------------- 插件层：agent/pre-step 触发判定 ---------------- */

async function setupPluginWithCurator(t, llmOptions = {}) {
  const made = makeLlm(llmOptions);
  const plugin = await setupPlugin(t, {
    context: { llm: made.llm, defaultModel: { provider: 'deepseek-account', model: 'deepseek-flash' } },
    config: { curatorEnabled: true, longTermMode: 'apply', autoSummary: true, curatorCooldownMs: 0 },
  });
  return { ...plugin, llm: made.llm, calls: made.calls };
}

async function firePreStep(handlers, agent, messages, turn, step) {
  const next = async () => ({ kind: 'enter', messages: [...messages] });
  return handlers.get('agent/pre-step')({ agent, messages, turn, step, modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash' }, signal: new AbortController().signal }, next);
}

test('插件层：新根会话 turn=1/step=1 触发一次长期综合，且 pre-step 不等待综合完成', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { tools, handlers, workspace, dir, calls } = await setupPluginWithCurator(t, { longTermGate: () => gate });
  const { agent, messages } = fakeAgent({ cwd: workspace, id: 'session-plugin-1' });
  await callTool(tools, 'memory_add', { content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] }, agent);
  messages.push({ role: 'user', content: [{ type: 'text', text: '你好' }] });
  // agent/created 不触发长期综合
  await handlers.get('agent/created')({ agent });
  assert.equal(calls.longTerm, 0);

  const decision = await firePreStep(handlers, agent, messages, 1, 1);
  assert.equal(decision.kind, 'enter');
  // 请求在后台异步发出，但 pre-step 已经返回（不等待综合完成）
  for (let i = 0; i < 40 && calls.longTerm === 0; i += 1) await sleep(10);
  assert.equal(calls.longTerm, 1, '首轮 pre-step 已发出综合请求');
  release();
  await sleep(60);
  const summary = await readFile(path.join(dir, 'memories', 'memory_summary.md'), 'utf8');
  assert.match(summary, /钢琴曲/, '综合完成后摘要落盘');
});

test('插件层：工具循环、后续轮次、旧会话重开、子代理、其他工作区都不触发', async (t) => {
  const { calls, handlers, workspace, dir } = await setupPluginWithCurator(t);
  const root = fakeAgent({ cwd: workspace, id: 'session-plugin-2' });
  const messages = [{ role: 'user', content: [{ type: 'text', text: '你好' }] }];
  await handlers.get('agent/created')({ agent: root.agent });
  // 工具循环（step 2..3）与第二轮：不触发
  await firePreStep(handlers, root.agent, messages, 1, 2);
  await firePreStep(handlers, root.agent, messages, 1, 3);
  await firePreStep(handlers, root.agent, messages, 2, 1);
  assert.equal(calls.longTerm, 0);
  // 旧会话重开（代理重建后再到 turn 1 也不可能；这里验证 agent/disposed、session/disposed 不触发）
  handlers.get('agent/disposed')({ agent: root.agent });
  handlers.get('session/disposed')({ header: root.agent.session.header });
  await sleep(20);
  assert.equal(calls.longTerm, 0);
  // 子代理（parentSession / delegationDepth）与其他工作区：pre-step 直接返回，不触发
  const child = fakeAgent({ cwd: workspace, id: 'session-child' });
  child.agent.session.header.parentSession = 'session-plugin-2';
  child.agent.session.header.delegationDepth = 1;
  await firePreStep(handlers, child.agent, messages, 1, 1);
  const outside = fakeAgent({ cwd: `${dir}/其他工作区`, id: 'session-outside' });
  await firePreStep(handlers, outside.agent, messages, 1, 1);
  assert.equal(calls.longTerm, 0);
  // 真正的新根会话触发（后台异步发出请求）
  await firePreStep(handlers, root.agent, messages, 1, 1);
  for (let i = 0; i < 40 && calls.longTerm === 0; i += 1) await sleep(10);
  assert.equal(calls.longTerm, 1);
  // 同一会话再次到达 1/1 也不重复触发
  await firePreStep(handlers, root.agent, messages, 1, 1);
  await sleep(30);
  assert.equal(calls.longTerm, 1);
});

test('插件层：memory_consolidate action=synthesize 为显式手动综合入口，冻结时拒绝', async (t) => {
  const { tools, workspace, calls } = await setupPluginWithCurator(t);
  const { agent } = fakeAgent({ cwd: workspace, id: 'session-plugin-3' });
  await callTool(tools, 'memory_add', { content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] }, agent);
  const applied = await callTool(tools, 'memory_consolidate', { action: 'synthesize' }, agent);
  assert.match(String(applied), /长期综合已完成/);
  assert.equal(calls.longTerm, 1);
  await callTool(tools, 'memory_consolidate', { mode: 'manual' }, agent);
  const frozen = await callTool(tools, 'memory_consolidate', { action: 'synthesize' }, agent);
  assert.match(String(frozen), /manual-frozen/);
  assert.equal(calls.longTerm, 1, '冻结时不调模型');
});
