import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeLifecycle,
  diffFields,
  historyRecord,
  isEffective,
  isEmotionallySignificant,
  normalizeAffect,
  normalizeConfidence,
  normalizeEvidenceType,
  normalizeValidity,
  planMerge,
  scoreSignificance,
  shouldExpire,
  supersessionChain,
  validityOf,
} from '../lib/lifecycle.js';

const NOW = new Date('2026-12-18T12:00:00+08:00');

function entry(overrides = {}) {
  return {
    id: 'mem-00000001',
    createdAt: '2026-12-01T10:00:00+08:00',
    content: '用户说以后周六晚上一起整理记忆库',
    summary: '周六一起整理记忆库的约定',
    tags: ['约定'],
    importance: 2,
    ...overrides,
  };
}

test('有效性判定区分删除、归档、历史、过期与当前', () => {
  assert.equal(validityOf(entry(), NOW), 'current');
  assert.equal(validityOf(entry({ status: 'deleted' }), NOW), 'deleted');
  assert.equal(validityOf(entry({ archivedAt: '2026-12-10T00:00:00+08:00' }), NOW), 'archived');
  assert.equal(validityOf(entry({ validity: 'historical' }), NOW), 'superseded');
  assert.equal(validityOf(entry({ supersededBy: 'mem-00000002' }), NOW), 'superseded');
  assert.equal(validityOf(entry({ validity: 'expired' }), NOW), 'expired');
  assert.equal(validityOf(entry({ validUntil: '2026-12-02T00:00:00+08:00' }), NOW), 'expired');
  assert.equal(isEffective(entry(), NOW), true);
  assert.equal(isEffective(entry({ validity: 'expired' }), NOW), false);
});

test('有效性/证据/情感/可信度字段归一', () => {
  assert.equal(normalizeValidity('历史'), 'historical');
  assert.equal(normalizeValidity('失效'), 'expired');
  assert.equal(normalizeValidity('乱写'), 'current');
  assert.equal(normalizeEvidenceType('推断'), 'inference');
  assert.equal(normalizeEvidenceType('fact'), 'fact');
  assert.equal(normalizeAffect('9'), 5);
  assert.equal(normalizeAffect('-2'), 0);
  assert.equal(normalizeConfidence(0.62), 62);
  assert.equal(normalizeConfidence(88), 88);
});

test('近期状态类记忆按 TTL 到期，其他分类不受影响', () => {
  const mood = entry({ category: 'recent.mood', createdAt: '2026-11-01T10:00:00+08:00' });
  assert.equal(shouldExpire(mood, NOW, 720), true);
  assert.equal(shouldExpire(mood, NOW, 2000), false);
  const preference = entry({ category: 'identity.preference', createdAt: '2026-01-01T10:00:00+08:00' });
  assert.equal(shouldExpire(preference, NOW, 720), false);
  assert.equal(shouldExpire(entry({ category: 'recent.mood', validity: 'expired' }), NOW, 720), false);
});

test('情感显著性评分会识别情感、纪念、连续性、成长与未来关联', () => {
  const warm = scoreSignificance({
    content: '第一次一起看《旧词典》，用户说很开心，还说以后每次都要一起听',
    summary: '第一次一起整理旧书',
    importance: 2,
  });
  assert.ok(warm.total >= 6);
  assert.equal(typeof warm.level, 'string');
  assert.ok(warm.memorial >= 1);
  assert.equal(isEmotionallySignificant({ content: '一起听着歌，用户说舍不得', affect: 3 }), true);
  const flat = scoreSignificance({ content: '端口改成 8080', importance: 0 });
  assert.ok(flat.total <= 1);
});

test('合并计划保留来源、标签、分类与最大重要度', () => {
  const a = entry({ id: 'mem-00000001', tags: ['约定'], category: 'relation.mode', importance: 1, affect: 1 });
  const b = entry({ id: 'mem-00000002', tags: ['约定', '习惯'], category: 'relation.mode', importance: 3, affect: 4, related: ['mem-00000009'] });
  const plan = planMerge([a, b]);
  assert.equal(plan.category, 'relation.mode');
  assert.equal(plan.importance, 3);
  assert.equal(plan.affect, 4);
  assert.deepEqual(plan.mergedFrom, ['mem-00000001', 'mem-00000002']);
  assert.ok(plan.tags.includes('习惯'));
  assert.ok(plan.related.includes('mem-00000009'));
  assert.match(plan.content, /并入 mem-00000001/);
  assert.throws(() => planMerge([a]), /至少需要两条/);
});

test('替代链与生命周期描述可追溯历史变化', () => {
  const entries = [
    entry({ id: 'mem-00000001', validity: 'historical', supersededBy: 'mem-00000002' }),
    entry({ id: 'mem-00000002', validity: 'historical', supersededBy: 'mem-00000003', supersedes: 'mem-00000001' }),
    entry({ id: 'mem-00000003', supersedes: 'mem-00000002', category: 'identity.preference' }),
  ];
  const chain = supersessionChain(entries, 'mem-00000003');
  assert.deepEqual(chain.map((item) => item.id), ['mem-00000003', 'mem-00000002', 'mem-00000001']);
  const described = describeLifecycle(entries[2], NOW);
  assert.match(described, /状态=current/);
  assert.match(described, /分类=核心人格与身份 \/ 个人偏好/);
  assert.match(described, /替代=mem-00000002/);
});

test('变更差异与历史记录格式稳定', () => {
  const before = entry({ category: 'recent.mood', validity: 'current' });
  const after = { ...before, category: 'identity.preference', validity: 'expired' };
  assert.deepEqual(diffFields(before, after), ['category', 'validity']);
  const record = historyRecord({ action: 'invalidate', id: 'mem-00000001', reason: '过期', before, after, fields: ['validity'] });
  assert.equal(record.action, 'invalidate');
  assert.equal(record.fields[0], 'validity');
  assert.equal(record.before.category, 'recent.mood');
  assert.equal(record.after.validity, 'expired');
});
