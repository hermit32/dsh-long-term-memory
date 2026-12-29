/**
 * Dreaming 2.0.4 收尾修复回归测试：
 * 1) deferred 待处理队列的持久化/合并/放弃/去重/超限/自动放弃；
 * 2) 真实请求数统一（推理强度回退计入单轮 3 次上限）；
 * 3) 自适应输出预算（6000 → 12000 → 16000，仅截断才升档，上限可配、受路由钳制）；
 * 4) 推理强度可配置并记录实际值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { CuratorService } from '../lib/curator.js';
import {
  DreamingService,
  applyDreamOps,
  buildDreamInput,
  buildDreamSystemPrompt,
  MAX_DREAM_LLM_CALLS,
  MAX_PENDING_CORE,
} from '../lib/dreaming.js';
import { makeTempDir, fixedNow, sequenceIds } from './helpers.js';

const ACTIVE_IDS = ['mem-00000001', 'mem-00000002', 'mem-00000003', 'mem-00000004'];
const DP_A = 'dp-11111111';
const DP_B = 'dp-22222222';

async function setup(t, options = {}) {
  const dir = await makeTempDir(t);
  const memoryDir = path.join(dir, 'memories');
  const store = new MemoryStore({ memoryDir, now: fixedNow(), idFactory: sequenceIds() });
  await store.init();
  const core = new FloatingCore({ memoryDir, now: fixedNow(), maxItems: 10, itemMaxBytes: 600 });
  await core.init();
  for (const text of [
    ['用户喜欢在周末整理旧书目录，先看工具清单。', '整理偏好'],
    ['用户不喜欢别人代翻珍贵书页，重要步骤要先问。', '相处方式'],
    ['用户要求制作书签时保持同一套秋季植物纹样。', '手工'],
    ['用户明确说过不接古籍售卖的建议。', '边界'],
  ]) {
    await store.add({ content: text[0], summary: text[1], tags: ['测试'], importance: 2 });
  }
  for (let index = 0; index < (options.coreCount ?? 0); index += 1) {
    await core.add({
      title: `既有主题 ${index}`,
      body: `这是第 ${index} 条早已存在的综合结论，内容互不相同。`,
      sources: ACTIVE_IDS.slice(0, 2),
    }, { activeIds: ACTIVE_IDS, allowUnknownSources: true });
  }

  const calls = [];
  const script = options.script ?? (() => ({ text: JSON.stringify({ core: [], promotions: [], needsConfirmation: [] }) }));
  const curator = {
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text, maxTokens, purpose, controls });
      const reply = await script(calls.length, { system, text, maxTokens, purpose, controls });
      if (reply instanceof Error) throw reply;
      const value = typeof reply === 'string' ? { text: reply } : (reply ?? {});
      const truncated = value.truncated === true || value.finishKind === 'max-tokens';
      const body = String(value.text ?? '');
      return {
        text: body,
        usage: [{
          attempt: purpose,
          maxTokens,
          reasoningEffort: options.effortUnsupported ? null : (controls?.reasoningEffort ?? null),
          textChars: body.length,
          reasoningChars: 0,
          finish: truncated ? 'max-tokens' : 'stop',
          truncated,
        }],
        finishKind: truncated ? 'max-tokens' : 'stop',
        maxTokens,
        reasoningEffort: options.effortUnsupported ? null : (controls?.reasoningEffort ?? null),
        requests: Math.max(1, Number(value.requests) || 1),
      };
    },
    async synthesizeLongTerm() {
      return { skipped: true, reason: 'test-long-term' };
    },
  };
  const config = {
    dreamingEnabled: true,
    dreamingIntervalHours: 24,
    dreamingMinNewMemories: 6,
    dreamingRunsPerDay: 50,
    dreamingMaxBytes: 48000,
    dreamingMaxTokens: 12000,
    dreamingMaxOutputTokens: options.outputTokens ?? 6000,
    dreamingMaxOutputTokensCap: options.outputCap ?? 16000,
    dreamingReasoningEffort: options.reasoningEffort ?? 'low',
    dreamingMaxPendingCore: options.maxPending ?? MAX_PENDING_CORE,
    dreamingPendingAttempts: options.pendingAttempts ?? 3,
    dreamingCooldownMs: 1,
    dreamingCandidates: 60,
    coreMaxItems: 10,
    coreItemMaxBytes: 600,
    coreMinSources: 2,
    coreOverlapThreshold: 0.6,
    longTermMode: 'apply',
  };
  const dreaming = new DreamingService({ store, core, curator, config, now: fixedNow() });
  dreaming.route = options.route ?? { provider: 'test-provider', model: 'test-model' };
  await dreaming.init();
  return { dir, memoryDir, store, core, dreaming, curator, config, calls };
}

const plan = (ops, extra = {}) => JSON.stringify({ core: ops, promotions: [], needsConfirmation: [], ...extra });
const dp = (id, title, sources = ACTIVE_IDS.slice(0, 2), attempts = 0) => ({
  id,
  title,
  body: `待处理结论：${title}`,
  sources: [...sources],
  attempts,
  firstDeferredAt: '2026-12-10T00:00:00.000Z',
  lastDeferredAt: '2026-12-10T00:00:00.000Z',
  reason: '核心已满',
});

/* ---------- 1. 持久化 ---------- */

test('满容量新增被延后时，内容与来源持久化进 state.pending', async (t) => {
  const { dreaming, core, memoryDir } = await setup(t, {
    coreCount: 10,
    script: () => plan([{ op: 'add', title: '新主题', body: '用户最近开始整理旧书目录。', sources: ACTIVE_IDS.slice(0, 2), reason: '新主题' }]),
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'noop');
  assert.equal(result.deferred.length, 1);
  const state = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.equal(state.pending.length, 1);
  const item = state.pending[0];
  assert.match(item.id, /^dp-[0-9a-f]{8}$/);
  assert.equal(item.title, '新主题');
  assert.ok(item.body.includes('旧书目录'));
  assert.deepEqual(item.sources, ACTIVE_IDS.slice(0, 2));
  assert.equal(item.attempts, 1);
  assert.ok(item.firstDeferredAt);
  assert.equal(core.items.length, 10);
  assert.equal(result.pendingAfter.length, 1);
});

test('下一轮输入带上待处理区块，提示词要求必须先处理', async (t) => {
  const { dreaming, calls } = await setup(t, { coreCount: 10 });
  dreaming.state.pending = [dp(DP_A, '待合并的结论')];
  await dreaming.runOnce('test', { force: true });
  const first = calls[0];
  assert.ok(first.text.includes('## 待处理新增'));
  assert.ok(first.text.includes(DP_A));
  assert.ok(first.text.includes('待处理结论：待合并的结论'));
  assert.ok(first.text.includes('来源: mem-00000001, mem-00000002'));
  assert.match(first.system, /必须先处理/);
  assert.ok(first.system.includes('"op":"drop"'));
});

/* ---------- 2. 合并 / 放弃 / 超时 ---------- */

test('模型用 update 合并待处理新增：队列清空、核心更新', async (t) => {
  const { dreaming, core, calls } = await setup(t, { coreCount: 3 });
  dreaming.state.pending = [dp(DP_A, '待合并的结论')];
  const presetIds = core.items.map((item) => item.id);
  dreaming.curator.callLlm = async (system, text, maxTokens, purpose, controls) => {
    calls.push({ system, text, maxTokens, purpose, controls });
    return {
      text: plan([{ op: 'update', id: presetIds[0], title: '合并后的主题', body: '合并后的新结论。', sources: ACTIVE_IDS.slice(0, 2), deferred: [DP_A], reason: '吸收待处理' }]),
      usage: [{ attempt: purpose, maxTokens, reasoningEffort: 'low', textChars: 10, reasoningChars: 0, finish: 'stop', truncated: false }],
      finishKind: 'stop',
      maxTokens,
      reasoningEffort: 'low',
      requests: 1,
    };
  };
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.adopted, [DP_A]);
  assert.equal(result.pendingAfter.length, 0);
  assert.equal(dreaming.state.pending.length, 0);
  assert.equal(core.items.find((item) => item.id === presetIds[0]).title, '合并后的主题');
});

test('模型用 drop 明确放弃：队列清空、核心不动、记录理由', async (t) => {
  const { dreaming, core, memoryDir } = await setup(t, { coreCount: 3 });
  dreaming.state.pending = [dp(DP_A, '过时的结论')];
  dreaming.curator.callLlm = async (system, text, maxTokens, purpose, controls) => ({
    text: plan([{ op: 'drop', id: DP_A, reason: '已被新事实取代' }]),
    usage: [{ attempt: purpose, maxTokens, reasoningEffort: 'low', textChars: 10, reasoningChars: 0, finish: 'stop', truncated: false }],
    finishKind: 'stop',
    maxTokens,
    reasoningEffort: 'low',
    requests: 1,
  });
  const before = core.items.map((item) => item.title);
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'noop');
  assert.equal(result.dropped.length, 1);
  assert.equal(result.dropped[0].id, DP_A);
  assert.match(result.dropped[0].reason, /新事实取代/);
  assert.equal(dreaming.state.pending.length, 0);
  assert.deepEqual(core.items.map((item) => item.title), before);
  const journal = await readFile(path.join(memoryDir, 'journal.jsonl'), 'utf8');
  assert.match(journal, /"dropped":\[\{"id":"dp-11111111"/);
});

test('连续未处理会累加 attempts，达到上限后自动放弃（不无限重试）', async (t) => {
  const { dreaming } = await setup(t, { coreCount: 10, pendingAttempts: 3, script: () => plan([]) });
  dreaming.state.pending = [dp(DP_A, '总被忽略的结论', ACTIVE_IDS.slice(0, 2), 0)];
  const attemptsSeen = [];
  for (let index = 0; index < 4; index += 1) {
    await dreaming.runOnce(`round-${index}`, { force: true });
    attemptsSeen.push(dreaming.state.pending.map((item) => item.attempts));
  }
  assert.deepEqual(attemptsSeen, [[1], [2], [3], []]);
  assert.equal(dreaming.state.pending.length, 0);
});

test('来源全部失效的待处理条目自动放弃', async (t) => {
  const { dreaming, store } = await setup(t, { coreCount: 3, script: () => plan([]) });
  // 用一条不被浮动核心引用的记忆，避免删除后触发 CORE_DELETED_SOURCE 整批拒绝。
  const victim = (await store.listActive())[2];
  dreaming.state.pending = [dp(DP_A, '来源会消失的结论', [victim.id])];
  await store.forget(victim.id, '测试删除');
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.dropped.length, 1);
  assert.match(result.dropped[0].reason, /来源已全部删除或失效/);
  assert.equal(dreaming.state.pending.length, 0);
});

/* ---------- 3. 队列去重与上限 ---------- */

test('applyDreamOps：同内容只保留一条，超过上限淘汰最旧的', () => {
  const core = Array.from({ length: 10 }, (_, index) => ({
    id: `fc-0000000${index % 10}`,
    title: `旧主题 ${index}`,
    body: `第 ${index} 条旧结论`,
    sources: ['mem-00000001'],
    pinned: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }));
  const pending = [];
  for (let index = 0; index < 13; index += 1) {
    pending.push({
      id: `dp-${String(index).padStart(8, '0')}`,
      title: `旧待处理 ${index}`,
      body: `内容 ${index}`,
      sources: ['mem-00000001'],
      attempts: 0,
      firstDeferredAt: `2026-01-0${(index % 9) + 1}T00:00:00.000Z`,
      lastDeferredAt: `2026-01-0${(index % 9) + 1}T00:00:00.000Z`,
    });
  }
  const parsed = {
    core: [
      { op: 'add', title: '同内容新增', body: '同一段待处理内容。', sources: ['mem-00000001', 'mem-00000002'] },
      { op: 'add', title: '同内容新增', body: '同一段待处理内容。', sources: ['mem-00000001', 'mem-00000002'] },
    ],
  };
  const result = applyDreamOps(parsed, {
    core,
    activeIds: ['mem-00000001', 'mem-00000002'],
    maxItems: 10,
    itemMaxBytes: 600,
    overflowPolicy: 'defer-adds',
    pending,
    maxPending: 12,
    pendingAttempts: 3,
  });
  assert.equal(result.validationError, null);
  assert.equal(result.pendingAfter.length, 12);
  assert.ok(result.deferred.length === 1, '同内容的新增在 pending 里只留一条');
  const ids = result.pendingAfter.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(result.dropped.some((item) => /淘汰最久未处理的/.test(item.reason)));
});

/* ---------- 4. 请求计数：effort 回退计入上限 ---------- */

test('推理强度回退受 maxRequests 约束：额度为 1 时不再补发', async (t) => {
  const dir = await makeTempDir(t);
  const seen = [];
  const llm = {
    async prepareCall(options) {
      seen.push(options);
      if (options.reasoningEffort) {
        const error = new Error('provider "fake" model "fake" does not support reasoning effort "low"');
        error.code = 'UNSUPPORTED_REASONING_EFFORT';
        throw error;
      }
      return {
        config: { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: options.maxTokens },
        async *stream() {
          yield { type: 'text-delta', text: '{"core":[],"promotions":[],"needsConfirmation":[]}' };
          yield { type: 'finish', finish: { kind: 'stop' } };
        },
      };
    },
  };
  const curator = new CuratorService({ store: { memoryDir: dir }, llm, route: { provider: 'deepseek-account', model: 'deepseek-flash' }, config: { curatorTimeoutMs: 5000 } });
  await assert.rejects(
    () => curator.callLlm('sys', 'text', 6000, 'dreaming', { singleAttempt: true, reasoningEffort: 'low', maxRequests: 1 }),
    /reasoning/i,
  );
  assert.equal(seen.length, 1, '额度耗尽后不再发第二次');
});

test('maxRequests=2 时回退可以发出，并回报真实的 2 次请求', async (t) => {
  const dir = await makeTempDir(t);
  const seen = [];
  const llm = {
    async prepareCall(options) {
      seen.push(options);
      if (options.reasoningEffort) {
        throw new Error('provider "fake" model "fake" does not support reasoning effort "low"');
      }
      return {
        config: { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: options.maxTokens },
        async *stream() {
          yield { type: 'text-delta', text: '{"core":[],"promotions":[],"needsConfirmation":[]}' };
          yield { type: 'finish', finish: { kind: 'stop' } };
        },
      };
    },
  };
  const curator = new CuratorService({ store: { memoryDir: dir }, llm, route: { provider: 'deepseek-account', model: 'deepseek-flash' }, config: { curatorTimeoutMs: 5000 } });
  const result = await curator.callLlm('sys', 'text', 6000, 'dreaming', { singleAttempt: true, reasoningEffort: 'low', maxRequests: 2 });
  assert.equal(result.requests, 2);
  assert.equal(seen.length, 2);
  assert.equal(result.reasoningEffort, null);
});

test('单轮真实请求数不超过 3：一次调用就吃掉 3 个额度后不再重试', async (t) => {
  const { dreaming } = await setup(t, {
    coreCount: 0,
    script: () => ({ text: '{"core": [ 不是 JSON', requests: 3 }),
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.llmRequests, 3);
  assert.equal(result.llmCalls, 1);
  assert.match(result.errors.join(' '), /最多 3 次模型请求/);
});

test('两次调用共 3 次请求后不再发第三次', async (t) => {
  let calls = 0;
  const { dreaming } = await setup(t, {
    script: () => {
      calls += 1;
      return calls === 1
        ? { text: '{"core": [ 不是 JSON', requests: 2 }
        : { text: '{"core": [ 还不是 JSON', requests: 1 };
    },
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.llmCalls, 2);
  assert.equal(result.llmRequests, 3);
  assert.equal(MAX_DREAM_LLM_CALLS, 3);
});

/* ---------- 5. 自适应预算 ---------- */

test('初始 6000；确认截断后升到 12000，并记录升档', async (t) => {
  let calls = 0;
  const { dreaming, calls: seen } = await setup(t, {
    script: () => {
      calls += 1;
      return calls === 1
        ? { text: '{"core":[{"op":"add","title":"被截断', truncated: true }
        : { text: plan([]) };
    },
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'noop');
  assert.equal(seen[0].maxTokens, 6000);
  assert.equal(seen[1].maxTokens, 12000);
  assert.equal(result.outputBudget, 12000);
  assert.equal(result.budgetEscalated, true);
  assert.deepEqual(result.budgetSteps, [6000, 12000, 16000]);
  assert.equal(dreaming.state.budget.index, 1);
});

test('普通 JSON 格式错误不提高预算', async (t) => {
  let calls = 0;
  const { dreaming, calls: seen } = await setup(t, {
    script: () => {
      calls += 1;
      return calls === 1 ? '{"core": [ 不是 JSON' : plan([]);
    },
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(seen[0].maxTokens, 6000);
  assert.equal(seen[1].maxTokens, 6000);
  assert.equal(result.budgetEscalated, false);
});

test('预算上限可配置，也受路由声明上限钳制', async (t) => {
  const capped = await setup(t, {
    outputCap: 8000,
    script: (n) => (n === 1 ? { text: '{"core":[{"op":"add', truncated: true } : { text: plan([]) }),
  });
  await capped.dreaming.runOnce('test', { force: true });
  assert.deepEqual(capped.dreaming._budgetSteps(), [6000, 8000]);
  assert.equal(capped.calls[1].maxTokens, 8000);

  const routed = await setup(t, {
    route: { provider: 'test-provider', model: 'test-model', maxOutputTokens: 7000 },
    script: (n) => (n === 1 ? { text: '{"core": [{"op":"add', truncated: true } : { text: plan([]) }),
  });
  assert.deepEqual(routed.dreaming._budgetSteps(), [6000, 7000]);
  await routed.dreaming.runOnce('test', { force: true });
  assert.equal(routed.calls[1].maxTokens, 7000);
});

test('已确认需要更高预算的模型，下一轮直接从该档开始', async (t) => {
  let calls = 0;
  const { dreaming, calls: seen } = await setup(t, {
    script: () => {
      calls += 1;
      return calls === 1
        ? { text: '{"core":[{"op":"add', truncated: true } : { text: plan([]) };
    },
  });
  await dreaming.runOnce('test', { force: true });
  await dreaming.runOnce('test-2', { force: true });
  assert.equal(seen[2].maxTokens, 12000, '第二轮直接从 12000 起步');
});

/* ---------- 6. 推理强度可配置 + 记录 ---------- */

test('推理强度可配置：high 照传，off 不传', async (t) => {
  const high = await setup(t, { reasoningEffort: 'high', script: () => plan([]) });
  await high.dreaming.runOnce('test', { force: true });
  assert.equal(high.calls[0].controls.reasoningEffort, 'high');
  assert.equal(high.dreaming.state.lastRun.model.reasoningEffortUsed, 'high');

  const off = await setup(t, { reasoningEffort: 'off', script: () => plan([]) });
  await off.dreaming.runOnce('test', { force: true });
  assert.equal(off.calls[0].controls.reasoningEffort, undefined);
  assert.equal(off.dreaming.state.lastRun.reasoningRequested, null);
});

test('运行记录包含实际强度、预算、请求数与 token', async (t) => {
  const { dreaming, memoryDir } = await setup(t, { reasoningEffort: 'medium', script: () => plan([]) });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.model.reasoningEffortUsed, 'medium');
  assert.equal(result.outputBudget, 6000);
  assert.equal(result.llmRequests, 1);
  assert.equal(result.llm[0].requests, 1);
  const journal = await readFile(path.join(memoryDir, 'journal.jsonl'), 'utf8');
  const line = journal.split('\n').filter(Boolean).map((item) => JSON.parse(item)).filter((item) => item.op === 'dreaming-run').at(-1);
  assert.equal(line.reasoningEffort, 'medium');
  assert.equal(line.outputBudget, 6000);
  assert.equal(line.llmRequests, 1);
  assert.deepEqual(line.pending, []);
  assert.deepEqual(line.adopted, []);
  assert.deepEqual(line.dropped, []);
});

/* ---------- 7. 输入/提示词与队列摘要 ---------- */

test('buildDreamInput 的待处理区块受预算限制，没有队列时不出现', () => {
  const base = {
    core: [],
    entries: [],
    maxBytes: 48000,
    maxTokens: 12000,
    maxItems: 10,
    itemMaxBytes: 600,
  };
  const empty = buildDreamInput(base);
  assert.equal(empty.pending, 0);
  assert.ok(!empty.text.includes('## 待处理新增'));
  assert.ok(!empty.system.includes('必须先处理'));

  const withPending = buildDreamInput({ ...base, pending: [dp(DP_A, '甲'), dp(DP_B, '乙')] });
  assert.equal(withPending.pending, 2);
  assert.ok(withPending.text.includes('## 待处理新增'));
  assert.ok(withPending.text.includes(DP_A) && withPending.text.includes(DP_B));
  assert.match(withPending.system, /必须先处理/);
  const prompt = buildDreamSystemPrompt({ maxItems: 10, itemMaxBytes: 600, currentItems: 10, pendingCount: 2 });
  assert.match(prompt, /待处理新增：输入里列了 2 条/);
});