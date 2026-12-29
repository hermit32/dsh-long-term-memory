import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir, fixedNow } from './helpers.js';
import {
  MEMOIR_HEADER,
  MEMOIR_ID_RE,
  MemoirStore,
  parseMemoir,
  renderMemoir,
  renderMemoirItem,
  renderMemoirSection,
  scoreMemoirCandidate,
} from '../lib/memoir.js';

async function setup(t, options = {}) {
  const dir = await makeTempDir(t);
  const store = new MemoirStore({ memoryDir: dir, now: fixedNow(), ...options });
  await store.init();
  return { dir, store };
}

test('回忆录条目渲染与解析可往返', () => {
  const item = {
    id: 'mm-1a2b3c4d',
    at: '2026-12-01T21:00:00+08:00',
    title: '第一次一起听《旧词典》',
    category: 'relation.memory',
    affect: 4,
    related: ['mem-11112222', 'mem-33334444'],
    background: '那天用户在实验室待到很晚',
    course: '用户说想让小满也听一遍\n放了三遍',
    followup: '之后成了固定晚安曲',
    quote: '用户：这首歌你也要记住',
    status: 'active',
    archivedAt: '',
    archiveReason: '',
  };
  const text = renderMemoir([item]);
  assert.match(text, /feiyu-memoir v1/);
  const parsed = parseMemoir(text);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.items.length, 1);
  assert.deepEqual(parsed.items[0], item);
});

test('回忆录新增、去重、修改与后续追加', async (t) => {
  const { store } = await setup(t);
  const first = await store.add({
    title: '第一次一起整理旧书',
    background: '实验室的夜里',
    course: '一起听《旧词典》',
    affect: 4,
    related: ['mem-11112222'],
  });
  assert.equal(first.created, true);
  assert.match(first.item.id, MEMOIR_ID_RE);
  assert.equal(first.item.category, 'relation.memory');

  const duplicate = await store.add({ title: '第一次一起整理旧书', background: '实验室的夜里', course: '一起听《旧词典》' });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.duplicate, true);

  const updated = await store.update(first.item.id, { followup: '后来成了晚安曲', affect: 5 }, 'test');
  assert.equal(updated.changed, true);
  assert.deepEqual(updated.fields.sort(), ['affect', 'followup']);

  const appended = await store.appendFollowup(first.item.id, '第二天用户又提起');
  assert.match(appended.item.followup, /后来成了晚安曲\n第二天用户又提起/);
  const list = await store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].affect, 5);
});

test('回忆录归档、恢复与关联清理', async (t) => {
  const { store } = await setup(t);
  const created = await store.add({ title: '雨夜一起回家', course: '共撑一把伞', related: ['mem-11112222', 'mem-33334444'] });
  const archived = await store.archive(created.item.id, '测试归档');
  assert.equal(archived.changed, true);
  assert.equal((await store.list()).length, 0);
  assert.equal((await store.list({ includeArchived: true })).length, 1);
  assert.equal((await store.restore(created.item.id)).changed, true);
  assert.equal((await store.list()).length, 1);

  const reconciled = await store.reconcile(['mem-11112222']);
  assert.equal(reconciled.changed, true);
  const after = await store.get(created.item.id);
  assert.deepEqual(after.related, ['mem-11112222']);
});

test('回忆录写入历史版本并可统计', async (t) => {
  const { store } = await setup(t);
  await store.add({ title: '第一条', course: '内容一' });
  await store.add({ title: '第二条', course: '内容二' });
  const history = await store.history(10);
  assert.ok(history.length >= 2);
  const stats = await store.stats();
  assert.equal(stats.active, 2);
  assert.equal(stats.archived, 0);
  assert.ok(stats.bytes > 0);
  const text = await readFile(path.join(store.memoryDir, 'memoir.md'), 'utf8');
  assert.match(text, /第一条/);
});

test('坏块不影响其他回忆条目读取', async (t) => {
  const { dir, store } = await setup(t);
  await writeFile(path.join(dir, 'memoir.md'), [
    MEMOIR_HEADER,
    '',
    '## mm-00000001',
    '- 时间: 2026-12-01T21:00:00+08:00',
    '- 标题: 正常条目',
    '- 经过:',
    '  一起看番',
    '',
    '## mm-00000002',
    '- 标题: 缺时间',
    '',
  ].join('\n'), 'utf8');
  const items = await store.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '正常条目');
});

test('注入小节按预算截断并标注省略', () => {
  const items = Array.from({ length: 8 }, (_, index) => ({
    id: `mm-0000000${index}`,
    at: '2026-12-01T21:00:00+08:00',
    title: `回忆 ${index}`,
    course: '一起做过的一件小事'.repeat(6),
    affect: 3,
  }));
  const section = renderMemoirSection(items, { maxBytes: 600, maxTokens: 300 });
  assert.ok(section.shown > 0);
  assert.ok(section.shown < items.length);
  assert.match(section.text, /共同回忆录摘录/);
  assert.match(section.text, /未展示/);
  const empty = renderMemoirSection([], {});
  assert.equal(empty.text, '');
});

test('回忆候选打分识别共用时间、纪念、约定与称呼', () => {
  assert.ok(scoreMemoirCandidate({ text: '第一次和你一起修补旧词典，说好以后每年都修一本' }).score >= 3);
  assert.equal(scoreMemoirCandidate({ text: '端口改成 8080' }).score, 0);
});
