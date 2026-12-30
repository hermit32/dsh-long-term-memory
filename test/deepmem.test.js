import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from './helpers.js';
import { MemoryStore, parseEntries } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService, extractDeepJson, extractDeepTurns, ruleExtractTurns, validateDeepOps, buildExtractInput } from '../lib/deepmem.js';

const OLD = '2026-10-01T10:00:00+08:00';

async function setup(t, options = {}) {
  const dir = await makeTempDir(t);
  let seq = 0;
  const store = new MemoryStore({
    memoryDir: dir,
    now: () => new Date('2026-12-18T12:00:00+08:00'),
    idFactory: () => `mem-${String(++seq).padStart(8, '0')}`,
  });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: dir, now: () => new Date('2026-12-18T12:00:00+08:00') });
  await memoir.init();
  const curator = options.curator ?? { callLlm: null };
  const deep = new DeepMemoryService({
    store,
    memoir,
    curator,
    config: {
      deepEnabled: true,
      deepIncrementalEnabled: true,
      deepMinPendingTurns: 1,
      deepRunsPerHour: 100,
      deepCooldownMs: 0,
      deepMaxOpsPerCall: 12,
      deepTransientTtlHours: 720,
      deepConsolidationRunsPerDay: 5,
      ...(options.config ?? {}),
    },
    logger: { warn: () => {} },
  });
  await deep.init();
  return { dir, store, memoir, deep, curator, memDir: dir };
}

function turn(index, userText, assistantText = '好的，记住了。') {
  return {
    turn: index,
    startSeq: index * 10,
    endSeq: index * 10 + 9,
    startTime: Date.parse('2026-12-10T20:00:00+08:00') + index * 60_000,
    messages: [
      { role: 'user', seq: index * 10 + 2, text: userText },
      { role: 'assistant', seq: index * 10 + 6, text: assistantText },
    ],
    text: `USER: ${userText}\nASSISTANT: ${assistantText}`,
  };
}

test('validateDeepOps 拒绝无依据推断、未知目标与已遗忘内容', () => {
  const known = new Set(['mem-00000001']);
  const parsed = {
    memories: [
      { op: 'add', category: 'identity.preference', content: '用户喜欢浅木色、黄铜小件和旧纸气味', summary: '偏好', quote: '我最喜欢那种浅木色和旧纸气味' },
      { op: 'add', category: 'identity.values', content: '用户很怕麻烦别人', evidenceType: 'inference' },
      { op: 'update', targetId: 'mem-99999999', content: '不存在的目标', category: 'daily.habit' },
      { op: 'add', category: 'identity.basic', content: '用户今天又说了一遍那句被要求忘掉的话：周六一起整理记忆库', evidenceType: 'fact' },
    ],
    memoir: [{ title: '第一次一起逛旧书市集', course: '一起修补旧词典' }, { title: '缺内容' }],
    links: [{ from: 'mem-00000001', to: 'mem-00000001' }, { from: 'mem-00000001', to: 'mem-99999999' }],
    invalidate: [{ id: 'mem-00000001', reason: '已被新说法覆盖' }],
  };
  const { ops, errors } = validateDeepOps(parsed, {
    knownIds: known,
    forgottenTexts: ['用户说周六晚上一起整理记忆库'],
  });
  assert.equal(ops.memories.length, 1);
  assert.equal(ops.memories[0].category, 'identity.preference');
  assert.equal(ops.memories[0].evidenceType, 'fact');
  assert.equal(ops.memoir.length, 1);
  assert.equal(ops.links.length, 0);
  assert.equal(ops.invalidate.length, 1);
  assert.ok(errors.some((error) => /推断/.test(error)));
  assert.ok(errors.some((error) => /不存在/.test(error)));
  assert.ok(errors.some((error) => /遗忘/.test(error)));
});

test('validateDeepOps 分类缺失时按正文推断，情感与可信度归一', () => {
  const { ops } = validateDeepOps({
    memories: [{
      op: 'add',
      content: '用户希望先被问一句再动手，不喜欢擅自开工',
      summary: '先问再动手',
      affect: 9,
      confidence: 0.4,
    }],
  }, { knownIds: new Set() });
  assert.equal(ops.memories[0].category, 'relation.mode');
  assert.equal(ops.memories[0].affect, 5);
  assert.equal(ops.memories[0].confidence, 40);
});

test('extractDeepJson 容忍代码围栏与前后说明', () => {
  const fenced = '好的，结果如下：\n```json\n{"memories":[{"op":"add"}]}\n```\n以上。';
  assert.deepEqual(extractDeepJson(fenced).memories[0].op, 'add');
  assert.equal(extractDeepJson('没有 JSON'), null);
});

test('buildExtractInput 包含新增对话、已有目录与分类要求', () => {
  const text = buildExtractInput({
    sessionId: 'session-1',
    turns: [turn(1, '我最喜欢浅木色和旧纸气味，像旧书装订铺那样')],
    summary: '## 用户是谁\n用户是海边小镇的旧书装订学徒。',
    entries: [{ id: 'mem-00000001', summary: '已有记忆', createdAt: OLD, category: 'identity.basic', importance: 1 }],
    memoir: [{ id: 'mm-00000001', at: OLD, title: '一起逛旧书市集' }],
  });
  assert.match(text, /本次新增对话/);
  assert.match(text, /用户：我最喜欢浅木色和旧纸气味/);
  assert.match(text, /已有长期记忆/);
  assert.match(text, /mem-00000001/);
  assert.match(text, /已有共同回忆录目录/);
});

test('规则提取只收用户明说的耐久内容，并跳过运维流水与重复', () => {
  const turns = [
    turn(1, '我最喜欢旧纸和浅木色，像旧书装订铺那样。端口改成 8080 了，脚本路径也换了。'),
    turn(2, '第一次和你一起修补旧词典，说好以后每年都修一本。'),
    turn(3, '为什么这个报错还在？'),
  ];
  const existing = new Set();
  const first = ruleExtractTurns({ sessionId: 'session-1', turns, existingContents: existing, now: new Date('2026-12-18T12:00:00+08:00') });
  assert.ok(first.ops.memories.length >= 2);
  assert.ok(first.ops.memories.some((memory) => memory.category === 'identity.preference'));
  assert.ok(first.ops.memories.some((memory) => /修补/.test(memory.content)));
  assert.ok(!first.ops.memories.some((memory) => /端口改成/.test(memory.content)));
  assert.ok(first.ops.memories.every((memory) => memory.evidence?.[0]?.sessionId === 'session-1'));
  assert.ok(first.ops.memoir.length >= 1);
  const second = ruleExtractTurns({ sessionId: 'session-1', turns, existingContents: existing, now: new Date('2026-12-18T12:00:00+08:00') });
  assert.equal(second.ops.memories.length, 0, '同一批内容不应重复提取');
});

test('ingestSession 落库带分类/情感/证据，断点续传且幂等', async (t) => {
  const { store, deep, memDir } = await setup(t);
  const turns = [
    turn(1, '我最喜欢浅木色和旧纸气味，像旧书装订铺那样'),
    turn(2, '不许再擅自开工，先问一句'),
  ];
  const first = await deep.ingestSession({ sessionId: 'session-1', turns, engine: 'rule' });
  assert.ok(first.added >= 2);
  const active = await store.listActive();
  assert.ok(active.length >= 2);
  const preference = active.find((entry) => entry.category === 'identity.preference');
  assert.ok(preference, '应写入个人偏好分类');
  assert.equal(preference.evidenceType, 'fact');
  assert.equal(preference.sourceType, 'deep');
  assert.ok(preference.quote);
  // v2.1 修复：证据坐标与观察时间必须落库
  assert.ok(Array.isArray(preference.evidence) && preference.evidence.length === 1, '深度记忆必须保留 evidence');
  assert.equal(preference.evidence[0].sessionId, 'session-1');
  assert.ok(Number.isInteger(preference.evidence[0].turn) && preference.evidence[0].turn === 1);
  assert.ok(preference.evidence[0].quoteHash, '证据引文应带哈希');
  assert.ok(preference.observedAt, 'observedAt 必须保留');

  // 幂等：同一批 turns 再跑一次，不产生新条目。
  const again = await deep.ingestSession({ sessionId: 'session-1', turns, engine: 'rule' });
  assert.equal(again.added, 0);
  assert.equal((await store.listActive()).length, active.length);

  // 断点续传：新增一轮后只处理新增部分。
  const extended = [...turns, turn(3, '以后每个周六晚上一起整理记忆库')];
  const resumed = await deep.ingestSession({ sessionId: 'session-1', turns: extended, engine: 'rule' });
  assert.ok(resumed.added >= 1);
  assert.equal(resumed.lastTurn, 3);
  // v2.1 修复：统计要覆盖回合数与回忆录关联数
  const dmState = JSON.parse(await readFile(path.join(memDir, 'deepmem.json'), 'utf8'));
  assert.ok(dmState.totals.turns >= 3, 'totals.turns 必须累计');
  assert.ok(Number(dmState.totals.memoirLinks ?? 0) >= 1, '回忆录关联数必须累计');

  // 写入文件后仍可被解析回同样的新字段（round-trip）。
  const raw = await readFile(path.join(memDir, 'raw_memories.md'), 'utf8');
  const parsed = parseEntries(raw);
  const reparsed = parsed.find((entry) => entry.id === preference.id);
  assert.equal(reparsed.category, preference.category);
  assert.equal(reparsed.evidenceType, 'fact');
  assert.equal(reparsed.validity, 'current');
});

test('store 新增字段可持久化并支持关联/失效/替代', async (t) => {
  const { store } = await setup(t);
  const a = await store.add({
    content: '用户对松节油气味很敏感，工作台总要通风',
    summary: '工作台要通风',
    category: 'identity.values',
    affect: 3,
    evidenceType: 'inference',
    inferenceBasis: '用户多次提到工作台要保持通风',
    confidence: 0.7,
    related: [],
  });
  assert.equal(a.evidenceType, 'inference');
  assert.equal(a.confidence, 70);
  const b = await store.add({
    content: '用户现在能接受松节油的气味了',
    summary: '现在能接受气味',
    category: 'life.growthpoint',
    supersedes: a.id,
  });
  await store.supersede(a.id, b.id, '状态变化');
  const old = await store.get(a.id);
  assert.equal(old.validity, 'historical');
  assert.equal(old.supersededBy, b.id);
  const fresh = await store.get(b.id);
  assert.equal(fresh.supersedes, a.id);
  assert.ok(fresh.related.includes(a.id));

  const c = await store.add({ content: '用户最近在准备旧书市集', summary: '准备旧书市集', category: 'recent.event' });
  await store.invalidate(c.id, '已经考完');
  assert.equal((await store.get(c.id)).validity, 'expired');

  await store.link(b.id, c.id);
  const linked = await store.get(c.id);
  assert.ok(linked.related.includes(b.id));
});

test('合并记忆会新建条目并把来源转为历史', async (t) => {
  const { store, deep } = await setup(t);
  const a = await store.add({ content: '用户喜欢浅木色和黄铜小件', summary: '喜欢浅木色和黄铜', category: 'identity.preference', tags: ['手工'], importance: 1 });
  const b = await store.add({ content: '用户喜欢旧纸气味和木纹', summary: '喜欢旧纸气味和木纹', category: 'identity.preference', tags: ['手工', '偏好'], importance: 2 });
  const result = await deep.mergeEntries([a.id, b.id], { reason: '测试合并' });
  assert.equal(result.merged, true);
  assert.match(result.entry.content, /并入/);
  assert.equal(result.entry.category, 'identity.preference');
  const oldA = await store.get(a.id);
  assert.equal(oldA.validity, 'historical');
  assert.equal(oldA.supersededBy, result.entry.id);
  assert.deepEqual(result.entry.mergedFrom.sort(), [a.id, b.id].sort());
});

test('近期状态类记忆到期后标记失效而不是删除', async (t) => {
  const { store, deep } = await setup(t);
  const mood = await store.add({ content: '今天整理旧书有点累，压力很大', summary: '今天累', category: 'recent.mood', createdAt: OLD });
  const stable = await store.add({ content: '用户是旧书装订学徒', summary: '修旧书', category: 'identity.basic', createdAt: OLD });
  const result = await deep.expireTransient();
  assert.equal(result.expired, 1);
  assert.equal((await store.get(mood.id)).validity, 'expired');
  assert.equal((await store.get(stable.id)).validity, 'current');
  // 失效不等于删除：正文仍然在。
  assert.match((await store.get(mood.id)).content, /压力/);
});

test('2.4.2 周期整合：单阶段处理一批新增，只做关联与明确替代，不合并、不写回忆录（原“按分析结果合并重复、补记细节并写共同回忆”用例按新设计改写）', async (t) => {
  // 修改依据：2.4.2 取消“分析→执行”两阶段全量流程，周期整合改为每批新增记忆的单阶段结构化分析，
  // 不再物理合并重复条目、不再生成共同回忆录、不补写背景；只允许非破坏性关联与有明确证据的替代。
  const calls = [];
  const inputs = [];
  const curator = {
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ purpose, controls, maxTokens });
      inputs.push(String(text));
      return {
        text: JSON.stringify({
          noChanges: false,
          duplicates: [{ ids: ['mem-00000001', 'mem-00000002'], reason: '同一条音乐偏好' }],
          corrections: [{ oldId: 'mem-00000003', newId: 'mem-00000004', reason: '新记忆明确说已经改喝咖啡', explicit: true }],
          associations: [{ from: 'mem-00000001', to: 'mem-00000004', reason: '同一话题' }],
        }),
        finishKind: 'completed',
        requests: 1,
      };
    },
  };
  const { store, deep, memoir, memDir } = await setup(t, { curator, config: { deepConsolidationBatchSize: 4 } });
  await store.add({ content: '用户喜欢慢的钢琴曲', summary: '喜欢慢钢琴', category: 'identity.preference', tags: ['音乐'] });
  await store.add({ content: '用户挑歌按《夏影》来', summary: '按夏影挑歌', category: 'identity.preference', tags: ['音乐'] });
  await store.add({ content: '用户以前每天喝茶', summary: '以前喝茶', category: 'daily.habit', tags: ['饮食'] });
  await store.add({ content: '用户说现在改喝咖啡了，不喝茶了', summary: '改喝咖啡', category: 'daily.habit', tags: ['饮食'] });
  const due = await deep.dueConsolidation();
  assert.equal(due.due, true);
  assert.equal(due.pending, 4);
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, true);
  // 单阶段：只有一次 memory-deep-consolidate 调用，底层 maxRequests=1
  assert.deepEqual(calls.map((item) => item.purpose), ['memory-deep-consolidate']);
  assert.equal(calls[0].controls.singleAttempt, true);
  assert.equal(calls[0].controls.maxRequests, 1);
  assert.equal(result.run.requests, 1);
  // 输入只含本批 4 条新增（无旧记忆时无候选段），不含长期摘要或回忆录目录
  assert.match(inputs[0], /本批新增记忆（4 条）/);
  assert.equal(inputs[0].includes('相关旧记忆候选'), false);
  assert.equal(inputs[0].includes('长期记忆'), false);
  // associations → 双向关联；corrections(explicit) → 替代关系
  const a = await store.get('mem-00000001');
  assert.ok(a.related.includes('mem-00000004'));
  const d = await store.get('mem-00000004');
  assert.ok(d.related.includes('mem-00000001'));
  const oldC = await store.get('mem-00000003');
  assert.equal(oldC.validity, 'historical');
  assert.equal(oldC.supersededBy, 'mem-00000004');
  assert.equal(d.supersedes, 'mem-00000003');
  // 不合并、不删除、不写回忆录
  assert.equal((await store.listActive()).length, 4);
  assert.equal((await memoir.list()).length, 0);
  const state = JSON.parse(await readFile(path.join(memDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.consolidation.queue.length, 0, '批次完成后队列为空');
  assert.equal(state.consolidation.lastBatch.links, 1);
  assert.equal(state.consolidation.lastBatch.superseded, 1);
  assert.equal(state.consolidation.lastBatch.duplicates, 1);
  assert.equal(state.totals.merged, 0);
  assert.equal(state.totals.consolidated, 1);
});

test('深度整合失败：累计两次请求后延期并保留批次，不进入全局退避', async (t) => {
  const curator = {
    route: { provider: 'qwe', model: 'test-model' },
    async callLlm() {
      throw new Error('provider "qwe" model "test-model" does not support reasoning effort "low"');
    },
  };
  const { store, deep, memDir } = await setup(t, { curator });
  const entry = await store.add({ content: '用户喜欢慢的钢琴曲', summary: '喜欢慢钢琴', category: 'identity.preference' });
  // 2.4.2 修订：手动入口每次最多 2 次请求；失败后保留延期批次。
  const result = await deep.runConsolidation('manual');
  assert.equal(result.ok, false);
  assert.equal(result.requests, 2, '手动重试每次最多两次请求');
  assert.equal(result.nextRetryAt, null, '延期批次不自动退避重试');
  const due = await deep.dueConsolidation();
  assert.equal(due.due, false);
  assert.equal(due.reason, 'below-threshold');
  const state = JSON.parse(await readFile(path.join(memDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.consolidation.failure.count, 1);
  assert.ok(state.consolidation.failure.message);
  assert.equal(state.consolidation.queue.length, 0);
  assert.equal(state.consolidation.batches.length, 1);
  assert.equal(state.consolidation.batches[0].deferred, true);
  assert.deepEqual(state.consolidation.batches[0].ids, [entry.id]);
});

test('深度整合在没有模型路由时跳过并保留现状', async (t) => {
  const { store, deep } = await setup(t);
  await store.add({ content: '用户喜欢慢的钢琴曲', summary: '喜欢慢钢琴', category: 'identity.preference' });
  const result = await deep.runConsolidation('manual');
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'llm-unavailable');
});

test('深度记忆状态包含覆盖、回忆录与运行记录', async (t) => {
  const { store, deep, memoir } = await setup(t);
  await store.add({ content: '用户是海边小镇的旧书装订学徒', summary: '修旧书', category: 'identity.basic' });
  await memoir.add({ title: '一起整理记忆库', course: '周六晚上一起整理' });
  await deep.ingestSession({ sessionId: 'session-1', turns: [turn(1, '我最喜欢浅木色和旧纸气味')], engine: 'rule' });
  const status = await deep.status();
  assert.equal(status.enabled, true);
  assert.ok(status.coverage.counts['identity.basic'] >= 1);
  assert.equal(status.memoir.active, 1);
  assert.ok(status.totals.memories >= 1);
  assert.ok(status.cursors >= 1);
});

test('游标按 seq 兜底：回合号偏移不会漏掉续写回合', async (t) => {
  const { deep } = await setup(t);
  const first = [turn(1, '我最喜欢旧纸和浅木色'), turn(2, '不许擅自开工')];
  await deep.ingestSession({ sessionId: 's-seq', turns: first, engine: 'rule' });
  const cursor = deep.state.cursors['s-seq'];
  // 模拟旧版本 +1 偏移留下的偏大 lastTurn
  deep.state.cursors['s-seq'] = { ...cursor, lastTurn: 99, lastSeq: cursor.lastSeq };
  await deep._writeState({ cursors: deep.state.cursors });
  const resumed = await deep.ingestSession({ sessionId: 's-seq', turns: [...first, turn(3, '以后每个周六一起整理记忆库')], engine: 'rule' });
  assert.ok(resumed.turns >= 1, 'seq 更大的新回合应被继续处理');
});

test('extractDeepTurns 使用 turn/start 的回合号，不再整体 +1', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 5 } },
    { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '第一句用户发言' }], source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '回应' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 5 } },
    { seq: 5, type: 'turn/start', data: { turn: 6 } },
    { seq: 6, type: 'user/message', data: { content: [{ type: 'text', text: '第二句用户发言' }], source: { kind: 'user' } } },
    { seq: 7, type: 'turn/end', data: { turn: 6 } },
  ];
  const turns = extractDeepTurns(events);
  assert.deepEqual(turns.map((item) => item.turn), [5, 6]);
  assert.deepEqual(turns.map((item) => item.endSeq), [4, 7]);
});

test('extractDeepTurns 在没有 turn 号时按用户消息自增', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '第一句' }], source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好' }] } } },
    { seq: 4, type: 'turn/start', data: {} },
    { seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: '第二句' }], source: { kind: 'user' } } },
  ];
  const turns = extractDeepTurns(events);
  assert.deepEqual(turns.map((item) => item.turn), [1, 2]);
});

test('validateDeepOps 保留 evidence 与 observedAt', () => {
  const { ops, errors } = validateDeepOps({
    memories: [{
      op: 'add',
      category: 'identity.basic',
      content: '用户是海边小镇的旧书装订学徒',
      summary: '修旧书',
      quote: '我是修旧书的',
      evidence: [{ sessionId: 'session-1', turn: 3, seqStart: 10, seqEnd: 12, quote: '我是修旧书的' }],
      observedAt: '2026-12-01T20:00:00+08:00',
    }],
  }, { knownIds: new Set() });
  assert.deepEqual(errors, []);
  assert.equal(ops.memories.length, 1);
  assert.equal(ops.memories[0].evidence.length, 1);
  assert.equal(ops.memories[0].evidence[0].turn, 3);
  assert.equal(ops.memories[0].evidence[0].seqEnd, 12);
  assert.equal(ops.memories[0].observedAt, '2026-12-01T20:00:00+08:00');
});

test('validateDeepOps 丢弃非法证据坐标但不影响正文', () => {
  const { ops } = validateDeepOps({
    memories: [{
      op: 'add',
      category: 'identity.basic',
      content: '用户是海边小镇的旧书装订学徒',
      evidence: [{ sessionId: '', turn: 0, seqStart: -1, seqEnd: 0, quote: '' }],
    }],
  }, { knownIds: new Set() });
  assert.equal(ops.memories.length, 1);
  assert.deepEqual(ops.memories[0].evidence, []);
});

test('深度提取首轮请求带上 deepReasoningEffort 与 deepTimeoutMs', async (t) => {
  const calls = [];
  const curator = {
    route: { provider: 'qwe', model: 'deepseek-v4.1-flash-1017' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push({ purpose, controls });
      return { text: JSON.stringify({ memories: [], memoir: [], links: [], invalidate: [] }) };
    },
  };
  const { deep } = await setup(t, { curator });
  const parsed = await deep._extractWithLlm({
    sessionId: 'session-1',
    turns: [turn(1, '我最喜欢浅木色和旧纸气味')],
    summary: '',
    active: [],
    memoirItems: [],
  });
  assert.ok(parsed, '应返回解析后的 JSON');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].controls.reasoningEffort, 'low');
  assert.equal(calls[0].controls.timeoutMs, 180000);
});

test('模型拒绝推理强度后，后续深度调用不再发送该参数', async (t) => {
  let first = true;
  const calls = [];
  const curator = {
    route: { provider: 'qwe', model: 'deepseek-v4.1-flash-1017' },
    async callLlm(system, text, maxTokens, purpose, controls) {
      calls.push(controls);
      if (first) {
        first = false;
        throw new Error('provider "qwe" model "deepseek-v4.1-flash-1017" does not support reasoning effort "low"');
      }
      return { text: JSON.stringify({ memories: [], memoir: [], links: [], invalidate: [] }) };
    },
  };
  const { deep, memDir } = await setup(t, { curator });
  const failed = await deep._extractWithLlm({
    sessionId: 'session-1', turns: [turn(1, '第一句')], summary: '', active: [], memoirItems: [],
  });
  assert.equal(failed.parsed, null, '模型拒绝时必须返回失败，而不是假装成功');
  assert.match(String(failed.failure?.message ?? ''), /does not support reasoning effort/);
  const second = await deep._extractWithLlm({
    sessionId: 'session-1', turns: [turn(1, '第二句')], summary: '', active: [], memoirItems: [],
  });
  assert.ok(second.parsed, '第二次应返回可解析结果');
  assert.equal(calls[0].reasoningEffort, 'low');
  assert.equal(calls[1].reasoningEffort, undefined, '第二次调用应省略推理强度');
  const state = JSON.parse(await readFile(path.join(memDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.reasoning.effortSupported, false);
});
