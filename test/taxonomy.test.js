import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TAXONOMY,
  TAXONOMY_NODES,
  categoryPath,
  classifyText,
  coverageOf,
  isTransientCategory,
  isValidCategory,
  normalizeCategory,
  renderTaxonomyTree,
  taxonomyChoices,
  topCategoryId,
} from '../lib/taxonomy.js';

test('分类体系覆盖需求中的六大类与全部二级分类', () => {
  assert.deepEqual(TAXONOMY.map((top) => top.label), [
    '核心人格与身份',
    '情感与关系',
    '人生经历',
    '日常生活',
    '近期状态',
    '历史档案',
  ]);
  assert.equal(TAXONOMY_NODES.length, 23);
  const labels = TAXONOMY_NODES.map((node) => `${node.parentLabel}/${node.label}`);
  for (const expected of [
    '核心人格与身份/用户基本信息',
    '核心人格与身份/性格与价值观',
    '核心人格与身份/个人偏好',
    '情感与关系/情感需求',
    '情感与关系/相处方式',
    '情感与关系/共同回忆',
    '情感与关系/特殊称呼与玩笑',
    '情感与关系/情感边界',
    '人生经历/成长经历',
    '人生经历/重要人物',
    '人生经历/人生转折',
    '人生经历/个人成长',
    '日常生活/生活习惯',
    '日常生活/兴趣爱好',
    '日常生活/生活趣事',
    '日常生活/愿望与期待',
    '近期状态/当前情绪',
    '近期状态/最近发生的事情',
    '近期状态/尚未解决的烦恼',
    '近期状态/值得后续关心的事情',
    '历史档案/原始对话',
    '历史档案/情景事件',
    '历史档案/历史变化',
  ]) {
    assert.ok(labels.includes(expected), `缺少分类 ${expected}`);
  }
});

test('分类路径规范化接受 ID、中文路径与单独标签', () => {
  assert.equal(normalizeCategory('identity.basic'), 'identity.basic');
  assert.equal(normalizeCategory('核心人格与身份/用户基本信息'), 'identity.basic');
  assert.equal(normalizeCategory('核心人格与身份 > 用户基本信息'), 'identity.basic');
  assert.equal(normalizeCategory('用户基本信息'), 'identity.basic');
  assert.equal(normalizeCategory('情感与关系'), 'relation.need');
  assert.equal(normalizeCategory('不存在的分类'), '');
  assert.equal(normalizeCategory(''), '');
  assert.equal(isValidCategory('relation.memory'), true);
  assert.equal(isValidCategory('relation'), false);
  assert.equal(categoryPath('relation.memory'), '情感与关系 / 共同回忆');
  assert.equal(topCategoryId('relation.memory'), 'relation');
  assert.equal(isTransientCategory('recent.mood'), true);
  assert.equal(isTransientCategory('identity.basic'), false);
});

test('classifyText 按正文关键词推断，并保留置信度与依据', () => {
  const preference = classifyText({ text: '用户最喜欢浅木色、黄铜小件和旧纸气味' });
  assert.equal(preference.id, 'identity.preference');
  assert.ok(preference.confidence >= 0.4);
  assert.ok(preference.basis.length > 0);

  const boundary = classifyText({ text: '不许把私房姿势画出来，这是边界' });
  assert.equal(boundary.id, 'relation.boundary');

  const mood = classifyText({ text: '今天有点累，压力很大，睡不着' });
  assert.equal(mood.id, 'recent.mood');

  const byType = classifyText({ text: '别的内容', memoryType: 'boundary' });
  assert.equal(byType.id, 'relation.boundary');
  assert.match(byType.basis[0], /memoryType/);

  // 无法判断时返回空分类，不强行归类。
  assert.equal(classifyText({ text: '嗯。' }).id, '');
});

test('coverageOf 统计已填与空分类', () => {
  const coverage = coverageOf([
    { category: 'identity.basic' },
    { category: 'identity.basic' },
    { category: 'relation.memory' },
    { category: '' },
    { category: '未知' },
  ]);
  assert.equal(coverage.counts['identity.basic'], 2);
  assert.equal(coverage.counts['relation.memory'], 1);
  assert.ok(coverage.missing.includes('recent.care'));
  assert.ok(!coverage.missing.includes('identity.basic'));
});

test('分类树与提示清单可渲染', () => {
  const tree = renderTaxonomyTree();
  assert.match(tree, /核心人格与身份（identity）/);
  assert.match(tree, /用户基本信息（identity\.basic）/);
  const choices = taxonomyChoices();
  assert.match(choices, /relation\.boundary（情感与关系 \/ 情感边界）/);
});
