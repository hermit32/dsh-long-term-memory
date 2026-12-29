/**
 * v2.2 统一检索 + 冷库召回 + 删除/遗忘保护测试（纯函数 + 真实 store）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { searchUnified, collectCandidates, classifyEntryStatus, renderUnifiedToolResult } from '../lib/unified.js';
import { tokenize } from '../lib/search.js';
import { buildRecallQuery, detectHistoryIntent } from '../lib/retrieval.js';
import { bigramSketch, sketchOverlap } from '../lib/text.js';
import { fixedNow, makeTempDir, sequenceIds } from './helpers.js';
import { buildCorpus, ACTIVE_ENTRIES, ARCHIVE_ENTRIES, MEMOIR_ITEMS, CORE_ITEMS, SUMMARY_TEXT } from './recall-fixtures.js';

function queryFor(text, history = false) {
  const tokens = tokenize(text);
  return { primary: text, tokens, contextTokens: [], historyIntent: history, hints: undefined };
}

function run(text, options = {}) {
  return searchUnified({
    query: queryFor(text, options.historyIntent === true),
    corpus: options.corpus ?? buildCorpus(),
    options: {
      minScore: 2, candidatesMax: 30, injectMax: 12,
      maxBytes: 24000, maxTokens: 6000, relatedDepth: 2,
      historyBoost: 1.6, ...options,
    },
  });
}

test('六类来源都能被检索到（摘要/活跃/冷库/回忆录/核心/关联）', () => {
  const cases = [
    ['用户讨厌被催回消息', 'summary'],
    ['薄荷', 'active'],
    ['小时候掉进河里', 'archive'],
    ['跨年夜便利店', 'memoir'],
    ['睡前习惯', 'core'],
  ];
  for (const [text, source] of cases) {
    const result = run(text, { historyIntent: source === 'archive' });
    const sources = result.items.map((item) => (item.source === 'related' ? 'related' : item.source));
    assert.ok(result.items.length > 0, `「${text}」应有命中`);
    assert.ok(sources.includes(source), `「${text}」应命中 ${source}，实际：${sources.join(',')}`);
  }
  // 关联链：薄荷 → 睡前习惯（related）
  const related = run('薄荷晚上会怎样，跟用户的睡前习惯有关吗');
  assert.ok(related.items.some((item) => item.id === 'mem-a0000001'), '应通过 related 链找回睡前习惯条目');
});

test('历史提问才召回冷库与被替代信息，并标注状态', () => {
  const fresh = run('用户掉进河里');
  const freshArchive = fresh.items.find((item) => item.id === 'mem-b0000003');
  assert.ok(freshArchive, '冷库是历史事实、仍然有效，普通提问也可以召回');
  assert.equal(freshArchive.status, 'historical', '冷库条目标注为历史事实');

  const history = run('还记得用户小时候掉进河里吗', { historyIntent: true });
  const hit = history.items.find((item) => item.id === 'mem-b0000003');
  assert.ok(hit, '历史提问应召回冷库条目');
  assert.equal(hit.status, 'historical', '历史提问同样标注历史属性');

  assert.equal(classifyEntryStatus(ACTIVE_ENTRIES[11]), 'superseded', 'validity=superseded 判定为已被替代');
  const supersededFresh = run('用户讨厌下雨天');
  assert.ok(!supersededFresh.items.some((item) => item.id === 'mem-a0000012'), '非历史提问不返回已被替代信息');
  const supersededHistory = run('用户以前说过讨厌下雨天吗', { historyIntent: true, allowSuperseded: true });
  assert.ok(supersededHistory.items.some((item) => item.id === 'mem-a0000012'), '历史提问可返回已被替代信息');
});

test('空结果不硬塞：无关提问不返回任何记忆', () => {
  for (const text of ['今天天气不错', '帮我写一个快速排序算法']) {
    const result = run(text);
    assert.equal(result.items.length, 0, `「${text}」不该召回记忆`);
    assert.equal(result.render.text, '', '无命中时不生成注入文本');
  }
});

test('结果去重：同一条内容不会因多来源重复出现', () => {
  const corpus = buildCorpus();
  // 让摘要小节与活跃条目内容高度重合
  corpus.summaryText = `${SUMMARY_TEXT}\n\n## 宠物\n- 用户种了一盆薄荷，长得很旺，香气清新，喜欢晒太阳。`;
  const result = run('薄荷', { corpus });
  const tuanzi = result.items.filter((item) => item.text.includes('薄荷'));
  const sketches = tuanzi.map((item) => bigramSketch(item.text));
  for (let i = 0; i < sketches.length; i += 1) {
    for (let j = i + 1; j < sketches.length; j += 1) {
      assert.ok(sketchOverlap(sketches[i], sketches[j]) < 0.85, '近似重复内容应被去重');
    }
  }
});

test('预算生效：注入字节与 token 不超上限', () => {
  const corpus = buildCorpus();
  for (let i = 0; i < 40; i += 1) {
    corpus.entries.push({
      id: `mem-e${String(i).padStart(7, '0')}`,
      createdAt: '2026-11-20T12:00:00+08:00',
      tags: ['压力测试'], category: 'recent.event', importance: 1,
      summary: `压力测试第 ${i} 条：薄荷、睡前、下雨、旅行都提到了`,
      content: `压力测试第 ${i} 条正文：薄荷、睡前、下雨、旅行、耳机、花生、论文都提到了，用来验证预算截断。`.repeat(3),
      validity: 'current', related: [],
    });
  }
  const result = run('薄荷 睡前 下雨 旅行 耳机 花生 论文', { corpus, maxBytes: 4000, maxTokens: 900 });
  assert.ok(result.render.bytes <= 4000, `字节预算应生效，实际 ${result.render.bytes}`);
  assert.ok(result.render.tokens <= 900, `token 预算应生效，实际 ${result.render.tokens}`);
  assert.ok(result.render.used.length > 0, '预算内至少保留一条');
  assert.ok(result.items.length <= 12, '注入条数不超过上限');
});

test('候选上限生效：最多评估 30 条', () => {
  const corpus = buildCorpus();
  for (let i = 0; i < 80; i += 1) {
    corpus.entries.push({
      id: `mem-f${String(i).padStart(7, '0')}`,
      createdAt: '2026-11-20T12:00:00+08:00',
      tags: ['薄荷'], category: 'recent.event', importance: 1,
      summary: `薄荷相关第 ${i} 条`, content: `薄荷相关正文第 ${i} 条`, validity: 'current', related: [],
    });
  }
  const result = run('薄荷', { corpus, candidatesMax: 30, injectMax: 5 });
  assert.ok(result.items.length <= 5, '注入条数受 injectMax 约束');
  const all = collectCandidates({ query: queryFor('薄荷'), corpus, options: { minScore: 2 } });
  assert.ok(all.length > 30, '候选总数确实超过上限');
  assert.ok(result.stats.kept <= 30, `排序后只保留 ${result.stats.kept} 条候选（≤30）`);
});

test('删除/遗忘内容不会出现在检索结果里', () => {
  const corpus = buildCorpus();
  const forbidden = [bigramSketch(ACTIVE_ENTRIES[2].content)];
  const result = run('用户讨厌被催回消息', { corpus, forbiddenSketches: forbidden });
  assert.ok(!result.items.some((item) => item.id === 'mem-a0000003'), '命中遗忘指纹的条目必须被排除');
  assert.ok(result.dropped.some((item) => String(item.reason).includes('deleted-or-forgotten')), '丢弃原因要可追溯');
});

test('渲染包含来源/时间/状态/匹配依据，且给出读取原文的指引', () => {
  const result = run('薄荷', {});
  const text = result.render.text;
  assert.match(text, /相关记忆（按当前对话召回 · 自动）/);
  assert.match(text, /活跃记忆/);
  assert.match(text, /匹配依据/);
  assert.match(text, /memory_search|memory_lookup/);
  const tool = renderUnifiedToolResult(result.items, { stats: result.stats, maxBytes: 24000, maxTokens: 6000 });
  assert.match(tool.text, /【统一检索】/);
  assert.match(tool.text, /mem-a0000004/);
});

test('真实 store：冷库可检索，且读取不会把条目搬回活跃层', async (t) => {
  const dir = await makeTempDir(t);
  const memoryDir = path.join(dir, 'memories');
  const store = new MemoryStore({ memoryDir, now: fixedNow(), idFactory: sequenceIds() });
  await store.init();
  const kept = await store.add({ content: '用户喜欢在雨天整理旧书', summary: '雨天整理旧书', tags: ['音乐'], category: 'daily.hobby' });
  await store.archiveActive(kept.id, 'test');
  const archived = await store.listArchived();
  const active = await store.listActive();
  assert.ok(archived.some((entry) => entry.id === kept.id), '条目应在冷库');
  assert.ok(!active.some((entry) => entry.id === kept.id), '条目不应在活跃层');

  const result = searchUnified({
    query: queryFor('雨天旧书', true),
    corpus: { summaryText: '', entries: active, archived, memoir: [], core: [] },
    options: { minScore: 2, injectMax: 12, maxBytes: 24000, maxTokens: 6000, historyIntent: true },
  });
  assert.ok(result.items.some((item) => item.id === kept.id), '冷库条目应能被检索到');

  // 读取后状态不变：仍在冷库，活跃层没有它
  const archivedAfter = await store.listArchived();
  const activeAfter = await store.listActive();
  assert.ok(archivedAfter.some((entry) => entry.id === kept.id), '读取冷库不得移除条目');
  assert.ok(!activeAfter.some((entry) => entry.id === kept.id), '读取冷库不得自动恢复');
});

test('召回查询：权重与防自我强化', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '系统提示词不该算查询' }], source: { kind: 'system' } },
    { role: 'user', content: [{ type: 'text', text: '较早的用户提问：薄荷' }], source: { kind: 'user' } },
    { role: 'assistant', content: [{ type: 'text', text: '助手回答：薄荷很粘你' }] },
    { role: 'user', content: [{ type: 'text', text: '历史注入的记忆快照' }], source: { kind: 'feiyu-memory' } },
    { role: 'user', content: [{ type: 'text', text: '上次注入的相关记忆' }], source: { kind: 'feiyu-memory-recall' } },
    { role: 'tool', content: [{ type: 'text', text: '工具输出不该算查询' }] },
    { role: 'user', content: [{ type: 'text', text: '现在几点了，薄荷还好吗' }], source: { kind: 'user' } },
  ];
  const query = buildRecallQuery(messages, { contextTurns: 6 });
  assert.equal(query.primary, '现在几点了，薄荷还好吗', '主查询必须是最后一条真实用户消息');
  assert.ok(!query.context.includes('系统提示词'), '系统提示词不得进入查询');
  assert.ok(!query.context.includes('历史注入的记忆快照'), '历史注入记忆不得进入查询');
  assert.ok(!query.context.includes('工具输出'), '工具输出不得进入查询');
  assert.ok(query.context.includes('薄荷很粘你'), '助手发言只作为低权重上下文');
});

test('历史意图识别：明确词命中、弱词需要语境', () => {
  assert.equal(detectHistoryIntent('还记得上次说的约定吗').history, true);
  assert.equal(detectHistoryIntent('以前在餐馆打工那件事').history, true);
  assert.equal(detectHistoryIntent('又下雨了').history, false, '单独的"又"不算历史提问');
  assert.equal(detectHistoryIntent('又想起那次跨年').history, true, '"又" + 时间词才算');
  assert.equal(detectHistoryIntent('今天吃什么').history, false);
});

test('2C4.1 精准率门禁：无关长查询不因通用词元碰撞返回记忆，短问句保留召回', () => {
  const irrelevant = run('量子色动力学里胶子的自旋是怎么描述的？');
  assert.equal(irrelevant.items.length, 0, '无相关长查询不应返回记忆');
  const short = run('薄荷长得怎么样');
  assert.ok(short.items.some((item) => item.id === 'mem-a0000001' || item.id === 'mem-a0000003'), '短问句仍应召回相关记忆');
});

test('可插拔相似度接口：换成自定义实现后删除判定仍然生效', async (t) => {
  const dir = await makeTempDir(t);
  const store = new MemoryStore({ memoryDir: path.join(dir, 'memories'), now: fixedNow(), idFactory: sequenceIds() });
  await store.init();
  const entry = await store.add({ content: '用户决定把周末的空闲时间留给画画', summary: '周末画画', tags: ['约定'] });
  await store.forget(entry.id, '测试删除');
  // 长期遗忘记录保留原文，可被自定义"语义"相似度比对
  await store._addLongTermForgotten([{ content: '用户决定把周末的空闲时间留给画画' }], 'test');

  store.similarity = { kind: 'stub', similarity: (a, b) => (String(a).includes('画画') && String(b).includes('画画') ? 0.95 : 0) };
  const blocked = store.deletionVerdict({ content: '用户说周末想画画，别的都可以推掉' });
  assert.equal(blocked.blocked, true, '自定义相似度命中时应拦截');
  assert.ok(['tombstone-near', 'forgotten-near'].includes(blocked.layer));
});
