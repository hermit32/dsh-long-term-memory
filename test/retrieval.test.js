import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECALL_SOURCE_KIND,
  buildRetrievalInjection,
  recentQueryText,
  scoreText,
  selectRelevantEntries,
  selectRelevantMemoir,
  selectRelevantSections,
  splitSummarySections,
} from '../lib/retrieval.js';

// 完全虚构的“海边旧书修复学徒”场景，不对应任何真实经历、角色或偏好。
const SUMMARY = [
  '## 用户是谁',
  '用户是海边小镇的旧书修复学徒，正在整理工作台。',
  '',
  '## 手工偏好',
  '用户喜欢浅胡桃木色和黄铜小件，做木工时默认先画草图。',
  '',
  '## 相处方式',
  '用户习惯动手前先列材料清单。',
].join('\n');

const ENTRIES = [
  { id: 'mem-00000001', createdAt: '2026-12-01T10:00:00+08:00', summary: '用户在海边小镇当旧书学徒', tags: ['手工'], content: '用户决定在海边小镇当旧书学徒，整理旧书', category: 'recent.event' },
  { id: 'mem-00000002', createdAt: '2026-12-02T10:00:00+08:00', summary: '做木工默认先画草图', tags: ['木工'], content: '做木工默认先画草图，不直接开料', category: 'identity.preference' },
  { id: 'mem-00000003', createdAt: '2026-12-03T10:00:00+08:00', summary: '阳台的薄荷长得很快', tags: ['植物'], content: '阳台种了一盆薄荷，长得很旺', category: 'daily.fun' },
];

const MEMOIR_ITEMS = [
  { id: 'mm-00000001', at: '2026-11-20', title: '第一次一起逛旧书市集', course: '一起逛旧书市集到傍晚', affect: 4 },
  { id: 'mm-00000002', at: '2026-11-25', title: '一起整理旧书目录', course: '周日整理旧书目录', affect: 3 },
];

test('摘要按小节切分', () => {
  const sections = splitSummarySections(SUMMARY);
  assert.deepEqual(sections.map((section) => section.title), ['用户是谁', '手工偏好', '相处方式']);
  assert.match(sections[1].text, /先画草图/);
  const paragraphs = splitSummarySections('第一段内容\n\n第二段内容');
  assert.equal(paragraphs.length, 2);
});

test('打分对命中词敏感，标题加权', () => {
  const tokens = ['旧书', '学徒'];
  assert.ok(scoreText('用户决定当旧书学徒', tokens) > 0);
  assert.equal(scoreText('完全无关的内容', tokens), 0);
  assert.ok(scoreText('做木工', ['木工'], { headingBonus: 2 }) > scoreText('做木工', ['木工']));
});

test('按查询选择相关小节、条目与回忆', () => {
  const sections = selectRelevantSections(SUMMARY, '旧书 学徒 怎么安排', { minScore: 2 }).sections;
  assert.equal(sections.length, 1);
  assert.equal(sections[0].title, '用户是谁');

  const entries = selectRelevantEntries(ENTRIES, '旧书学徒', { minScore: 2 }).map((item) => item.entry.id);
  assert.equal(entries[0], 'mem-00000001');
  assert.ok(!entries.includes('mem-00000003'));

  const memoir = selectRelevantMemoir(MEMOIR_ITEMS, '一起逛旧书市集', { minScore: 2 }).map((item) => item.item.id);
  assert.equal(memoir[0], 'mm-00000001');
});

test('相关性注入只含命中片段，无命中时跳过', () => {
  const built = buildRetrievalInjection({
    queryText: '旧书 学徒 整理',
    summaryText: SUMMARY,
    entries: ENTRIES,
    memoir: MEMOIR_ITEMS,
    maxBytes: 3000,
    maxTokens: 1500,
  });
  assert.ok(built.text);
  assert.match(built.text, /相关记忆（按当前对话召回）/);
  assert.match(built.text, /旧书/);
  assert.equal(built.entryIds[0], 'mem-00000001');
  assert.ok(!built.entryIds.includes('mem-00000003'));
  assert.equal(built.hash.length, 64);

  const noMatch = buildRetrievalInjection({ queryText: 'zzz qqq', summaryText: SUMMARY, entries: ENTRIES, memoir: MEMOIR_ITEMS });
  assert.equal(noMatch.skip, 'no-match');
  assert.equal(noMatch.text, '');

  const noQuery = buildRetrievalInjection({ queryText: '', summaryText: SUMMARY, entries: ENTRIES });
  assert.equal(noQuery.skip, 'no-query');
});

test('相关性注入受预算约束，超预算时截掉整块', () => {
  const built = buildRetrievalInjection({
    queryText: '旧书 学徒 木工 薄荷',
    summaryText: SUMMARY,
    entries: [...ENTRIES, { id: 'mem-00000004', createdAt: '2026-12-04T10:00:00+08:00', summary: '做木工时薄荷香会飘到窗台', tags: ['植物', '木工'], content: '做木工时薄荷香会飘到窗台，书页也会有香味' }],
    memoir: MEMOIR_ITEMS,
    maxBytes: 700,
    maxTokens: 400,
  });
  assert.ok(built.text.length > 0);
  assert.ok(Buffer.byteLength(built.text, 'utf8') <= 900);
  assert.equal(built.clipped, true);
});

test('recentQueryText 跳过记忆快照与召回消息', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '旧的问题' }] },
    { role: 'user', source: { kind: 'feiyu-memory' }, content: [{ type: 'text', text: '记忆快照内容' }] },
    { role: 'user', source: { kind: RECALL_SOURCE_KIND }, content: [{ type: 'text', text: '召回内容' }] },
    { role: 'assistant', content: [{ type: 'text', text: '助手回复' }] },
    { role: 'user', content: [{ type: 'text', text: '现在问：旧书学徒' }] },
  ];
  const query = recentQueryText(messages, { maxTurns: 3, excludeKind: ['feiyu-memory', RECALL_SOURCE_KIND] });
  assert.match(query, /旧的问题/);
  assert.match(query, /旧书学徒/);
  assert.doesNotMatch(query, /记忆快照内容/);
  assert.doesNotMatch(query, /召回内容/);
});
