/**
 * 子代理 B 补充测试 · B 长期综合调度缺口
 *
 * 既有 test/long-term-trigger.test.js 已覆盖：20 轮只短期；新会话一次；同会话/无变化不调模型；并发单飞；
 * 不阻塞首轮；预跑短期整理（无在途运行）；失败不推进/下个会话重试；关闭/冻结；提名消费/失效；插件层判定。
 * 本文件补：
 *   B-1 新会话触发时 Curator 正在运行短期整理：等待其完成后再采集材料（材料包含等待期间新增的记忆）；
 *   B-2 start / onEarlyEvent / onTurnEnd / runOnce 等所有非新会话入口都不触发长期综合；
 *   B-3 memory_consolidate action=synthesize 在 preview 模式：只生成预览文件，不写摘要、不推进版本、
 *      同材料第二次返回 preview-unchanged；
 *   B-4 提名在 preview 模式不被消费（apply 成功后才确认）；status() 暴露新字段；
 *   B-5 Dreaming 提名跨重启保留、重复提名去重、确认后落盘。
 * 运行：node --test test/subagent-b-trigger.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { CuratorService } from '../lib/curator.js';
import { DreamingService } from '../lib/dreaming.js';
import { callTool, fakeAgent, setupPlugin, sleep, waitFor } from './v2-helpers.js';
import { makeTempDir, fixedNow, sequenceIds } from './helpers.js';

const WORKSPACE = 'C:\\memory-workspace';
const LONG_TERM_MARK = '长期记忆策展人';
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      if (options.shortTermGate) await options.shortTermGate();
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
      curatorStartupDelayMs: 50,
      scopeMaxBytes: 12000,
      scopeMaxTokens: 4000,
      ...config,
    },
  });
  await curator.init();
  return { dir, store, curator, sessions };
}

test('B-1 新会话触发时短期整理正在运行：等待其完成后才采集长期材料，材料包含等待期间新增的记忆', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let first = true;
  const { llm, calls } = makeLlm({ shortTermGate: async () => { if (first) { first = false; await gate; } } });
  const sessions = [makeSession('session-backlog', 20)];
  const { store, curator } = await setupCurator(t, { llm, sessions });
  const shortRun = curator.runOnce('threshold');
  let shortFinished = false;
  shortRun.then(() => { shortFinished = true; }, () => { shortFinished = true; });
  assert.ok(await waitFor(() => calls.shortTerm >= 1, 3000), '短期整理应已进入模型调用');
  await sleepMs(20);
  assert.ok(curator.running, '短期整理处于运行中（this.running 在途）');
  assert.equal(shortFinished, false, '短期整理尚未完成（被门控挂起）');

  const trigger = await curator.onNewRootSession('session-new-while-running');
  assert.equal(trigger.triggered, true);
  await sleepMs(40);
  assert.equal(calls.longTerm, 0, '短期整理未完成前不得发起长期综合');
  assert.equal(curator.state.longTerm.synthesizedAt, null);

  // 等待期间产生的新记忆（模拟 Curator 本轮写入或用户新增）
  const fresh = await store.add({ content: '用户最近开始喜欢爵士乐，周末会放爵士唱片。', summary: '偏好爵士乐', tags: ['偏好', '人物'], importance: 2 });
  release();
  await shortRun;
  await curator._autoSynthTask;
  assert.equal(calls.longTerm, 1, '短期整理完成后综合一次');
  assert.ok(calls.shortTerm >= 1);
  assert.ok(curator.state.longTerm.synthesizedAt, '成功后推进基线');
  const input = calls.inputs.at(-1);
  assert.ok(input.includes('爵士乐'), '长期综合材料应包含等待期间新增的记忆（先等短期整理，再采集）');
  assert.ok(input.includes(fresh.id) || input.includes('偏好爵士乐'));
  // 短期整理游标已推进，不再有到期待处理回合
  const scan = await curator.scan();
  assert.ok(scan.pendingTurns < 20);
});

test('B-2 start / onEarlyEvent / onTurnEnd / runOnce / scan 都不触发长期综合（唯一自动入口是新根会话）', async (t) => {
  const { llm, calls } = makeLlm();
  const sessions = [makeSession('session-a', 20)];
  const { curator } = await setupCurator(t, { llm, sessions });
  const synthesized = [];
  const original = curator._synthesizeLongTerm.bind(curator);
  curator._synthesizeLongTerm = (...args) => { synthesized.push(args[0]); return original(...args); };

  assert.equal((await curator.scan()).pendingTurns, 20);
  const early = await curator.onEarlyEvent('periodic-scan');
  assert.equal(early.triggered, true, '周期扫描只负责短期整理调度');
  const turnEnd = await curator.onTurnEnd();
  assert.equal(turnEnd.triggered, true, '轮末达到阈值只调度短期整理');
  await curator.start();
  assert.ok(await waitFor(() => curator.state.lastRun?.status, 4000), '定时器应完成一次短期整理');
  await sleepMs(300);
  const direct = await curator.runOnce('manual');
  assert.equal(direct.ok, true);
  await sleepMs(300);
  assert.equal(synthesized.length, 0, '任何非新会话入口都不得调用长期综合');
  assert.equal(calls.longTerm, 0);
  assert.ok(calls.shortTerm >= 1, '短期整理照常运行');
  assert.equal(curator.state.longTerm.synthesizedAt, null);
  await curator.close();
});

test('B-3 插件层 preview 模式：memory_consolidate action=synthesize 只生成预览，不写摘要；同材料第二次 preview-unchanged', async (t) => {
  const made = makeLlm({ longTermText: '# 示例长期记忆\n\n- 用户喜欢慢节奏的钢琴曲（预览稿）。' });
  const { tools, dir, workspace } = await setupPlugin(t, {
    context: { llm: made.llm, defaultModel: { provider: 'deepseek-account', model: 'deepseek-flash' } },
    config: { curatorEnabled: true, longTermMode: 'preview', autoSummary: true, curatorCooldownMs: 0 },
  });
  const { agent } = fakeAgent({ cwd: workspace, id: 'session-preview' });
  await callTool(tools, 'memory_add', { content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] }, agent);
  const summaryPath = path.join(dir, 'memories', 'memory_summary.md');
  const written = await callTool(tools, 'memory_consolidate', { summary: '# 示例长期记忆\n\n- 初始版本（手写）。', mode: 'auto' }, agent);
  assert.match(String(written), /已更新/);
  const before = await readFile(summaryPath, 'utf8');

  const preview = await callTool(tools, 'memory_consolidate', { action: 'synthesize' }, agent);
  assert.match(String(preview), /预览已生成/);
  assert.equal(made.calls.longTerm, 1);
  assert.equal(await readFile(summaryPath, 'utf8'), before, 'preview 模式不得改写长期摘要');
  const previewText = await readFile(path.join(dir, 'memories', 'long_term_preview.md'), 'utf8');
  assert.match(previewText, /预览稿/, '预览文件应包含模型输出');
  const previewMeta = JSON.parse(await readFile(path.join(dir, 'memories', 'long_term_preview.json'), 'utf8'));
  assert.equal(previewMeta.abnormalShrink, false);

  const again = await callTool(tools, 'memory_consolidate', { action: 'synthesize' }, agent);
  assert.match(String(again), /preview-unchanged/);
  assert.equal(made.calls.longTerm, 1, '同材料不重复调用模型');
  assert.equal(await readFile(summaryPath, 'utf8'), before);
});

test('B-4 提名在 preview 模式不被消费；切换 apply 成功后确认；status() 暴露 longTermAutoTrigger / pendingNominations / autoSynthInFlight', async (t) => {
  const made = makeLlm({ longTermText: '# 示例长期记忆\n\n- 用户偏好慢节奏钢琴曲。\n- 重要经历：用户完成了记忆系统升级。' });
  const { store, curator } = await setupCurator(t, { llm: made.llm, config: { longTermMode: 'preview' } });
  const nominated = await store.add({ content: '重要经历：用户完成了记忆系统升级，历时两周。', summary: '记忆系统升级完成', tags: ['经历'] });
  await store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  const nominations = { list: [{ id: nominated.id, why: '里程碑事件', at: '2026-12-30T00:00:00Z' }] };
  curator.nominations = {
    listNominations: () => nominations.list,
    acknowledgeNominations: async (ids) => { nominations.list = nominations.list.filter((item) => !ids.includes(item.id)); },
  };
  const first = await curator.synthesizeLongTerm('manual');
  assert.equal(first.preview, true);
  assert.equal(nominations.list.length, 1, 'preview 不确认提名');
  const second = await curator.synthesizeLongTerm('manual');
  assert.equal(second.preview, true);
  assert.equal(made.calls.longTerm, 2, '有待处理提名时每次都会重新生成预览（提名未被消费）');
  assert.equal(nominations.list.length, 1);

  curator.config.longTermMode = 'apply';
  const applied = await curator.synthesizeLongTerm('manual');
  assert.equal(applied.applied, true);
  assert.equal(nominations.list.length, 0, 'apply 成功后才确认提名');

  // status() 新字段
  const status = await curator.status();
  assert.equal(status.longTermAutoTrigger, 'new-root-session');
  assert.equal(status.pendingNominations, 0);
  assert.equal(status.autoSynthInFlight, false);
  assert.equal(status.longTermMode, 'apply');

  // in-flight 标记：综合任务挂起时为 true，结束后为 false
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const gated = makeLlm({ longTermGate: () => gate });
  const other = await setupCurator(t, { llm: gated.llm });
  await other.store.add({ content: '用户偏好慢节奏钢琴曲。', summary: '偏好钢琴曲', tags: ['偏好'] });
  assert.equal((await other.curator.onNewRootSession('s-inflight')).triggered, true);
  for (let i = 0; i < 40 && gated.calls.longTerm === 0; i += 1) await sleepMs(10);
  assert.equal((await other.curator.status()).autoSynthInFlight, true, '任务在途');
  release();
  await other.curator._autoSynthTask;
  assert.equal((await other.curator.status()).autoSynthInFlight, false, '任务结束');
});

test('B-5 Dreaming 提名跨重启保留：新进程读取同一 dreaming.json 仍能看到提名；重复提名去重；确认后落盘', async (t) => {
  const dir = await makeTempDir(t);
  const memoryDir = path.join(dir, 'memories');
  const store = new MemoryStore({ memoryDir, now: fixedNow(), idFactory: sequenceIds() });
  await store.init();
  const core = new FloatingCore({ memoryDir, now: fixedNow(), maxItems: 10 });
  await core.init();
  const seeds = [];
  for (const [text, summary] of [['用户喜欢在深夜看行情，默认看合约价。', '行情偏好'], ['用户讨厌被催，任务要一次做完。', '相处方式'], ['用户要求出图时保持鲸鱼娘人设一致。', '出图']]) {
    seeds.push(await store.add({ content: text, summary, tags: ['测试'], importance: 2 }));
  }
  const curator = {
    route: { provider: 'test', model: 'test-model' },
    async callLlm() {
      return { text: JSON.stringify({ core: [], promotions: [{ id: seeds[0].id, why: '重要经历：深夜看行情的习惯形成' }], needsConfirmation: [] }) };
    },
    async synthesizeLongTerm() { return { skipped: true, reason: 'test' }; },
  };
  const config = {
    dreamingEnabled: true, dreamingIntervalHours: 24, dreamingMinNewMemories: 6, dreamingRunsPerDay: 5, dreamingMaxBytes: 48000,
    dreamingMaxTokens: 12000, dreamingMaxOutputTokens: 3000, dreamingCooldownMs: 0, dreamingCandidates: 60, coreMaxItems: 10,
    coreItemMaxBytes: 600, coreMinSources: 2, coreOverlapThreshold: 0.6, longTermMode: 'apply',
  };
  const dreaming = new DreamingService({ store, core, curator, config, now: fixedNow(), privateWorkspace: WORKSPACE });
  dreaming.route = { provider: 'test', model: 'test-model' };
  await dreaming.init();
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.ok, true);
  assert.deepEqual(dreaming.listNominations().map((item) => item.id), [seeds[0].id]);
  await dreaming.close();

  // 重启：新实例读取同一目录
  const dreaming2 = new DreamingService({ store, core, curator, config, now: fixedNow(), privateWorkspace: WORKSPACE });
  dreaming2.route = { provider: 'test', model: 'test-model' };
  await dreaming2.init();
  const persisted = dreaming2.listNominations();
  assert.equal(persisted.length, 1, '提名应跨重启保留');
  assert.equal(persisted[0].id, seeds[0].id);
  assert.equal(persisted[0].why, '重要经历：深夜看行情的习惯形成', '提名理由保留');
  assert.equal(persisted[0].status, 'pending');

  // 重启后再次运行：同一来源重复提名不重复入队
  const again = await dreaming2.runOnce('promotions-again', { force: true });
  assert.equal(again.ok, true);
  assert.equal(dreaming2.listNominations().length, 1, '重复提名去重');

  // Curator 直接读取 Dreaming 的提名（index.js 中 curator.nominations = dreaming 的接线）
  const seen = await (async () => {
    const local = new CuratorService({
      store, sessionQuery: { async listSessions() { return []; }, async readSession() { throw new Error('x'); } },
      llm: null, route: { provider: 'p', model: 'm' }, privateWorkspace: WORKSPACE, config: { longTermMode: 'apply' },
    });
    local.nominations = dreaming2;
    return (await local.status()).pendingNominations;
  })();
  assert.equal(seen, 1);

  await dreaming2.acknowledgeNominations([seeds[0].id]);
  assert.equal(dreaming2.listNominations().length, 0);
  const state = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.equal(state.nominations.length, 0, '确认后落盘');
  await dreaming2.close();
});
