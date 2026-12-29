/**
 * Dreaming 2.0.3 修复回归测试：
 * 容量/字节限制统一、校验失败反馈修正、输出预算与单次尝试、失败退避与成功快照分离、
 * pinned 保护与正常更新。全部在临时记忆库副本上跑，不碰生产目录。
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
  coreBodyCharLimit,
  DEFAULT_DREAM_OUTPUT_TOKENS,
} from '../lib/dreaming.js';
import { makeTempDir, fixedNow, sequenceIds } from './helpers.js';

const ACTIVE_IDS = ['mem-00000001', 'mem-00000002', 'mem-00000003', 'mem-00000004'];

/** 十进制的 600 字节 = 190 个汉字（含 30 字节余量）。 */
const BODY_CHAR_LIMIT = coreBodyCharLimit(600);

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
  // 预置浮动核心（默认填满 10 条，用于"满容量"场景）。
  for (let index = 0; index < (options.coreCount ?? 0); index += 1) {
    await core.add({
      title: `既有主题 ${index}`,
      body: `这是第 ${index} 条早已存在的综合结论，内容互不相同。`,
      sources: ACTIVE_IDS.slice(0, 2),
    }, { activeIds: ACTIVE_IDS, allowUnknownSources: true });
  }
  const presetIds = core.items.map((item) => item.id);
  if (options.pinnedFirst && core.items.length > 0) {
    await core.setPinned(core.items[0].id, true, { activeIds: ACTIVE_IDS });
  }

  const calls = [];
  const script = options.script ?? (() => JSON.stringify({ core: [], promotions: [], needsConfirmation: [] }));
  const curator = {
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ system, text, maxTokens, purpose, controls });
      const reply = await script(calls.length, { system, text, maxTokens, purpose, controls });
      if (reply instanceof Error) throw reply;
      return {
        text: String(reply ?? ''),
        usage: [{ attempt: purpose, maxTokens, reasoningEffort: controls?.reasoningEffort ?? null, textChars: String(reply ?? '').length, reasoningChars: 0, finish: 'stop', truncated: false }],
        finishKind: 'stop',
        maxTokens,
        reasoningEffort: options.effortUnsupported ? null : (controls?.reasoningEffort ?? null),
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
    dreamingRunsPerDay: 5,
    dreamingMaxBytes: 48000,
    dreamingMaxTokens: 12000,
    dreamingMaxOutputTokens: options.outputTokens ?? 6000,
    dreamingCooldownMs: 0,
    dreamingCandidates: 60,
    coreMaxItems: 10,
    coreItemMaxBytes: 600,
    coreMinSources: 2,
    coreOverlapThreshold: 0.6,
    longTermMode: 'apply',
  };
  const dreaming = new DreamingService({ store, core, curator, config, now: fixedNow() });
  dreaming.route = { provider: 'test-provider', model: 'test-model' };
  await dreaming.init();
  return { dir, memoryDir, store, core, dreaming, curator, config, calls, presetIds };
}

function plan(ops, extra = {}) {
  return JSON.stringify({ core: ops, promotions: [], needsConfirmation: [], ...extra });
}

/* ---------- 1. 提示词 / JSON 示例 / 字节限制统一 ---------- */

test('提示词、JSON 示例与真实字节上限一致，并动态告知当前容量', () => {
  assert.equal(coreBodyCharLimit(600), BODY_CHAR_LIMIT);
  assert.equal(BODY_CHAR_LIMIT, 190);
  assert.ok(BODY_CHAR_LIMIT * 3 <= 600, '反推出的汉字上限必须落在字节硬上限内');

  const full = buildDreamSystemPrompt({ maxItems: 10, itemMaxBytes: 600, currentItems: 10 });
  assert.match(full, /190 个汉字/);
  assert.match(full, /600 字节/);
  assert.match(full, /≤190字综合结论/);
  assert.match(full, /已满（10\/10）/);
  assert.match(full, /禁止 add/);
  assert.doesNotMatch(full, /400 字/);

  const roomy = buildDreamSystemPrompt({ maxItems: 10, itemMaxBytes: 600, currentItems: 7 });
  assert.match(roomy, /7\/10/);
  assert.match(roomy, /本次最多还能新增 3 条/);
});

test('buildDreamInput 的表格头带占用信息，输出要求与字节上限一致', () => {
  const input = buildDreamInput({
    core: Array.from({ length: 10 }, (_, index) => ({
      id: `fc-0000000${index % 10}`,
      title: `主题 ${index}`,
      body: '正文',
      sources: ['mem-00000001', 'mem-00000002'],
    })),
    entries: [{ id: 'mem-00000001', summary: '整理', content: '用户喜欢周末整理旧书目录', tags: [], createdAt: '2026-11-01T00:00:00+08:00' }],
    maxBytes: 48000,
    maxTokens: 12000,
    maxItems: 10,
    itemMaxBytes: 600,
  });
  assert.match(input.text, /已满 10\/10：本次不要 add/);
  assert.match(input.text, /不得超过 190 个汉字（600 字节）/);
  assert.match(input.system, /已满（10\/10）/);
  assert.equal(input.freeSlots, 0);
  assert.equal(input.bodyCharLimit, BODY_CHAR_LIMIT);
});

/* ---------- 2. 满容量：校验失败反馈 + 修正成功 ---------- */

test('核心已满时 add 被拒绝，把 CORE_TOO_MANY 反馈给模型，一次修正后落盘', async (t) => {
  const { core, dreaming, calls, presetIds } = await setup(t, {
    coreCount: 10,
    script: (n) => (n === 1
      ? plan([{ op: 'add', title: '新增主题', body: '用户最近开始整理旧书目录。', sources: ACTIVE_IDS.slice(0, 2), reason: '新主题' }])
      : plan([
        { op: 'remove', id: presetIds[0], reason: '旧结论已被新事实取代' },
        { op: 'add', title: '新增主题', body: '用户最近开始整理旧书目录。', sources: ACTIVE_IDS.slice(0, 2), reason: '合并取代' },
      ])),
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'ok');
  assert.equal(result.ops.add, 1);
  assert.equal(result.ops.remove, 1);
  assert.equal(core.items.length, 10);
  assert.equal(calls.length, 2);
  assert.equal(result.validation.repaired, true);
  assert.equal(result.validation.code, 'CORE_TOO_MANY');
  // 修正请求必须带上具体错误与容量，而不是重新来一遍。
  const repair = calls[1];
  assert.equal(repair.purpose, 'dreaming-repair');
  assert.match(repair.text, /\[CORE_TOO_MANY\]/);
  assert.match(repair.text, /最多 10 条，当前 11 条/);
  assert.match(repair.text, /10\/10/);
  assert.match(repair.text, /190 个汉字/);
});

test('修正后仍然超限时，只延后本次新增，旧记忆一条不淘汰', async (t) => {
  const { core, dreaming, memoryDir } = await setup(t, {
    coreCount: 10,
    script: () => plan([
      { op: 'add', title: '新增甲', body: '用户喜欢按年份给旧书编号。', sources: ACTIVE_IDS.slice(0, 2), reason: '新主题' },
      { op: 'add', title: '新增乙', body: '用户习惯先清点再搬书箱。', sources: ACTIVE_IDS.slice(2, 4), reason: '新主题' },
    ]),
  });
  const before = core.items.map((item) => item.id).sort();
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'noop');
  assert.equal(result.ok, true);
  assert.equal(result.deferred.length, 2);
  assert.equal(result.ops.add, 0);
  assert.deepEqual(core.items.map((item) => item.id).sort(), before, '旧记忆不应被自动淘汰');
  const state = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.equal(state.lastRun.deferred.length, 2);
  assert.equal(state.lastRun.validation.repaired, true);
  assert.equal(state.lastRun.ops.add, 0);
});

/* ---------- 3. 正文超限 ---------- */

test('正文超过 600 字节被拒绝，错误反馈里带字节上限，修正后通过', async (t) => {
  const { core, dreaming, calls } = await setup(t, {
    coreCount: 5,
    script: (n) => (n === 1
      ? plan([{ op: 'add', title: '较长的结论', body: '书'.repeat(220), sources: ACTIVE_IDS.slice(0, 2), reason: '按旧提示词 400 字写' }])
      : plan([{ op: 'add', title: '较长的结论', body: '书'.repeat(150), sources: ACTIVE_IDS.slice(0, 2), reason: '压到 190 字以内' }])),
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'ok');
  assert.equal(calls.length, 2);
  assert.match(calls[1].text, /\[CORE_TOO_LARGE\]/);
  assert.match(calls[1].text, /600 字节/);
  const added = core.items.find((item) => item.title === '较长的结论');
  assert.ok(added);
  assert.ok(Buffer.byteLength(added.body, 'utf8') <= 600);
  assert.equal(core.items.length, 6);
});

/* ---------- 4. JSON 截断 ---------- */

test('首次输出被截断时只做一次严格格式重试，两次调用上限内成功', async (t) => {
  const { core, dreaming, calls } = await setup(t, {
    script: (n) => (n === 1
      ? '{"core":[{"op":"add","title":"截断的标题","body":"这段还没写完'
      : plan([{ op: 'add', title: '修复后的核心', body: '这次是完整 JSON。', sources: ACTIVE_IDS.slice(0, 2), reason: '合法' }])),
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'ok');
  assert.equal(result.retries, 1);
  assert.equal(result.llmCalls, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].purpose, 'dreaming-retry');
  assert.equal(core.items.length, 1);
});

test('两次截断后整次失败，且不写核心、留失败退避', async (t) => {
  const { core, dreaming, memoryDir } = await setup(t, { script: () => '{"core": [ 这不是 JSON' });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.llmCalls, 2);
  assert.equal(core.items.length, 0);
  const state = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.ok(state.failure, '失败必须留退避记录');
  assert.equal(state.failure.count, 1);
});

/* ---------- 5. 重复失败与退避 ---------- */

test('相同输入失败后退避：不重复跑、不推进成功快照', async (t) => {
  const { store, dreaming, memoryDir } = await setup(t, {
    script: () => new Error('模拟模型 500'),
  });
  const stateBefore = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  const first = await dreaming.runOnce('test', { force: true });
  assert.equal(first.status, 'failed');

  const stateAfter = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.deepEqual(stateAfter.sourceHashes, stateBefore.sourceHashes ?? {}, '失败不能把记忆标记为已处理');
  assert.equal(stateAfter.lastAppliedAt, stateBefore.lastAppliedAt ?? null);
  assert.equal(stateAfter.failure.count, 1);
  assert.ok(Date.parse(stateAfter.failure.nextRetryAt) > Date.now());

  // 同样输入 + 冷却已过 → 退避生效。
  dreaming.config.dreamingCooldownMs = 1;
  await new Promise((resolve) => setTimeout(resolve, 10));
  const due = await dreaming.dueNow();
  assert.equal(due.due, false);
  assert.equal(due.reason, 'failure-backoff');
  const skipped = await dreaming.runOnce('test');
  assert.equal(skipped.skipped, true);

  // 手动强制仍可立刻重试，并且相同输入再失败会翻倍退避。
  const forced = await dreaming.runOnce('test', { force: true });
  assert.equal(forced.status, 'failed');
  const stateThird = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.equal(stateThird.failure.count, 2);
  assert.ok(stateThird.failure.backoffMs > stateAfter.failure.backoffMs);

  // 记忆有变化 → 签名不同 → 立刻允许再试。
  await store.add({ content: '一条新的记忆，让输入发生变化。', summary: '新记忆', tags: ['测试'] });
  const dueAfterChange = await dreaming.dueNow();
  assert.notEqual(dueAfterChange.reason, 'failure-backoff');
});

/* ---------- 6. pinned 保护 ---------- */

test('pinned 条目不能被 remove / update，其它条目照常更新', async (t) => {
  const { core, dreaming, presetIds } = await setup(t, {
    coreCount: 3,
    pinnedFirst: true,
    script: () => plan([
      { op: 'remove', id: presetIds[0], reason: '想删固定的' },
      { op: 'update', id: presetIds[0], title: '改写固定的', body: '不该生效', sources: ACTIVE_IDS.slice(0, 2) },
      { op: 'update', id: presetIds[1], title: '既有主题 1', body: '更新后的第二条结论。', sources: ACTIVE_IDS.slice(0, 2), reason: '新事实' },
    ]),
  });
  const pinnedBefore = core.items.find((item) => item.id === presetIds[0]);
  const result = await dreaming.runOnce('test', { force: true });
  // 被跳过的 op 会进 errors（历史行为），所以这里允许 ok / partial 两种；关键是不落盘。
  assert.ok(['ok', 'partial'].includes(result.status));
  assert.equal(result.ops.update, 1);
  assert.equal(result.ops.remove, 0);
  assert.equal(result.skipped, 2);
  const pinnedAfter = core.items.find((item) => item.id === presetIds[0]);
  assert.equal(pinnedAfter.pinned, true);
  assert.equal(pinnedAfter.body, pinnedBefore.body);
  assert.equal(core.items.find((item) => item.id === presetIds[1]).body, '更新后的第二条结论。');
  assert.ok(result.skipReasons.some((item) => /已被用户固定/.test(item.reason)));
});

/* ---------- 7. 正常更新 ---------- */

test('正常更新：一次调用、预算 6000、低推理强度、日志记录模型与用量', async (t) => {
  const { core, dreaming, calls, memoryDir, presetIds } = await setup(t, {
    coreCount: 2,
    script: () => plan([
      { op: 'update', id: presetIds[0], title: '既有主题 0', body: '合并后的新结论。', sources: ACTIVE_IDS.slice(0, 2), reason: '合并' },
    ]),
  });
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.status, 'ok');
  assert.equal(result.ops.update, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxTokens, 6000);
  assert.equal(calls[0].controls.singleAttempt, true);
  assert.equal(calls[0].controls.reasoningEffort, 'low');
  assert.equal(result.model.provider, 'test-provider');
  assert.equal(result.model.model, 'test-model');
  assert.equal(result.model.reasoningEffortUsed, 'low');
  assert.equal(result.outputBudget, 6000);
  assert.equal(result.llm.length, 1);
  assert.equal(result.capacity.bodyCharLimit, BODY_CHAR_LIMIT);
  assert.equal(core.items.length, 2);

  const journal = await readFile(path.join(memoryDir, 'journal.jsonl'), 'utf8');
  const runLine = journal.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((item) => item.op === 'dreaming-run').at(-1);
  assert.equal(runLine.model, 'test-model');
  assert.equal(runLine.reasoningEffort, 'low');
  assert.equal(runLine.outputBudget, 6000);
  assert.equal(runLine.llmCalls, 1);
});

test('模型不接受推理强度时记住，下一轮不再重复试 low', async (t) => {
  const { dreaming, calls, memoryDir } = await setup(t, {
    effortUnsupported: true,
    script: () => plan([]),
  });
  const first = await dreaming.runOnce('test', { force: true });
  assert.equal(first.status, 'noop');
  assert.equal(calls[0].controls.reasoningEffort, 'low');
  assert.equal(first.model.reasoningEffortUsed, undefined);
  let state = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.equal(state.reasoning.effortSupported, false);

  const second = await dreaming.runOnce('test2', { force: true });
  assert.equal(second.status, 'noop');
  assert.equal(calls[1].controls.reasoningEffort, undefined, '不支持时不再传 reasoningEffort');
  state = JSON.parse(await readFile(path.join(memoryDir, 'dreaming.json'), 'utf8'));
  assert.equal(state.reasoning.requested, 'low');
  assert.equal(state.reasoning.observed, null);
});

test('默认输出预算回落到 6000，即使配置里没有该字段', async (t) => {  const { dreaming } = await setup(t);
  delete dreaming.config.dreamingMaxOutputTokens;
  const status = await dreaming.status();
  assert.equal(status.outputBudget, DEFAULT_DREAM_OUTPUT_TOKENS);
  assert.equal(DEFAULT_DREAM_OUTPUT_TOKENS, 6000);
});

/* ---------- 8. applyDreamOps 直测：容量策略不按时间淘汰 ---------- */

test('applyDreamOps：defer-adds 只延后新增，不改旧条目；默认仍然是整批拒绝', () => {
  const core = Array.from({ length: 10 }, (_, index) => ({
    id: `fc-0000000${index % 10}`,
    title: `旧主题 ${index}`,
    body: `第 ${index} 条旧结论`,
    sources: ['mem-00000001'],
    pinned: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }));
  const parsed = { core: [{ op: 'add', title: '新主题', body: '新结论', sources: ['mem-00000001', 'mem-00000002'] }] };
  const strict = applyDreamOps(parsed, { core, activeIds: ['mem-00000001', 'mem-00000002'], maxItems: 10 });
  assert.equal(strict.validationError.code, 'CORE_TOO_MANY');

  const lenient = applyDreamOps(parsed, { core, activeIds: ['mem-00000001', 'mem-00000002'], maxItems: 10, overflowPolicy: 'defer-adds' });
  assert.equal(lenient.validationError, null);
  assert.equal(lenient.ops.length, 0);
  assert.equal(lenient.deferred.length, 1);
  assert.deepEqual(lenient.next.map((item) => item.id).sort(), core.map((item) => item.id).sort());
});

/* ---------- 9. curator 调用层：单次尝试 + effort 不被支持时去参重试 ---------- */

test('callLlm 单次尝试模式：只带 effort 发一次；effort 不被支持时去参重试一次', async (t) => {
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
  const curator = new CuratorService({
    store: { memoryDir: dir },
    llm,
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    config: { curatorTimeoutMs: 5000 },
  });
  const result = await curator.callLlm('sys', 'text', 6000, 'dreaming', { singleAttempt: true, reasoningEffort: 'low' });
  assert.ok(result.text.includes('"core"'));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].reasoningEffort, 'low');
  assert.equal(seen[1].reasoningEffort, undefined);
  assert.equal(result.reasoningEffort, null);
  assert.equal(result.maxTokens, 6000);
  // 诊断里既有被拒绝的 effort 尝试，也有去参后的成功尝试。
  assert.equal(result.usage.length, 2);
  assert.match(String(result.usage[0].error ?? ''), /does not support reasoning/);
  assert.equal(result.usage[1].reasoningEffort, null);
});