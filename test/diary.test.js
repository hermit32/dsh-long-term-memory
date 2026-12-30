import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { MemoirStore, renderMemoir } from '../lib/memoir.js';
import { readDiary } from '../lib/diary.js';
import { DeepMemoryService } from '../lib/deepmem.js';
import { MemoryStore } from '../lib/store.js';
import { EmbeddingClient, contentHash } from '../lib/embedding/client.js';
import { VectorIndex } from '../lib/embedding/index-store.js';
import { searchUnified } from '../lib/unified.js';
import { buildSafeCandidatePool } from '../lib/assisted-retrieval.js';
import { makeTempDir } from './helpers.js';
import { setupPlugin, hitRoute, fakeAgent, callTool, waitFor } from './v2-helpers.js';

const story = { title: '风筝', course: '蓝线绕过竹架', at: '2026-04-02', id: 'mm-12345678', related: ['mem-abcdef01'] };
const archived = { ...story, id: 'mm-00000009', status: 'archived', at: '2026-04-03' };

test('旧配置 400 仍能写入第 401 条，重开、归档、恢复不丢原文', async t => {
  const dir = await makeTempDir(t);
  const store = await new MemoirStore({ memoryDir: dir, maxItems: 400 }).init();
  const many = Array.from({ length: 400 }, (_, i) => ({ ...story, title: '片段 ' + i, id: 'mm-' + String(i).padStart(8, '0') }));
  await writeFile(store.file, renderMemoir(many));
  const { item } = await store.add(story);
  assert.equal((await store.list()).length, 401);
  assert.ok((await store.add(story)).duplicate);
  await store.archive(many[0].id);
  await store.add({ ...story, title: '试飞' });
  await store.restore(many[0].id);
  const reopened = new MemoirStore({ memoryDir: dir });
  assert.equal((await reopened.list()).length, 402);
  assert.equal((await reopened.get(item.id)).course, story.course);
  assert.equal((await reopened.get(many[0].id)).title, '片段 0');
});

test('坏块与重复 ID 不允许被写回覆盖，仍能只读查看正常记录', async t => {
  const store = await new MemoirStore({ memoryDir: await makeTempDir(t) }).init();
  for (const raw of [renderMemoir([story, story]), renderMemoir([story]) + '\n## bad\n']) {
    await writeFile(store.file, raw);
    assert.equal((await store.list()).length, 1);
    await assert.rejects(store.add({ title: '试飞' }), /停止写入/);
    await assert.rejects(store.archive(story.id), /停止写入/);
    assert.equal(await readFile(store.file, 'utf8'), raw);
  }
});

test('北京时间跨日、顺序、日期待定、原话和后续、同一事件保留来源及跨日关联', () => {
  const early = { ...story, id: 'mm-00000001', at: '2026-04-01T16:10:00Z', quote: '听到风了吗', followup: '次日再试' };
  const entries = [archived, story, { ...story, id: 'mm-00000007', at: '2026年4月2日 11:21' }, early,
    { ...early, id: 'mm-00000002' }, { ...story, id: 'mm-00000003', at: '2026-02-30' }];
  const first = readDiary(entries);
  assert.equal(first.date, '2026-04-02');
  assert.deepEqual(first.moments.map(m => m.clock), ['00:10', '11:21', '']);
  assert.equal(first.moments[0].ids.length, 2);
  assert.equal(first.moments[0].followup, early.followup);
  assert.deepEqual(first.linked, ['undated']);
  assert.equal(readDiary(entries, { date: 'undated' }).moments[0].at, '2026-02-30');
  assert.deepEqual(readDiary(entries, { query: '听到' }).moments[0].quote, early.quote);
  const last = readDiary(entries, { includeArchived: true });
  assert.equal(last.date, '2026-04-03');
  assert.equal(last.moments[0].archived, true);
  assert.ok(last.linked.includes(first.date));
  assert.deepEqual(readDiary(entries, { date: '2026-04-09' }).moments, []);
  assert.throws(() => readDiary(entries, { date: '2026-04-31' }));
  assert.equal(readDiary([]).moments.length, 0);
});

test('按日读取仅返回所选日，归档可显式检索且不恢复，原话仅由日记直接搜索', async t => {
  const { dir, workspace, tools, routes } = await setupPlugin(t);
  const { agent } = fakeAgent({ cwd: workspace });
  const act = args => callTool(tools, 'memory_memoir', args, agent);
  const add = await act({ ...story, action: 'add', quote: '燕尾纸鸢' });
  const id = /mm-[a-f0-9]{8}/.exec(add)[0];
  await act({ action: 'add', title: '第二日独有标记', at: '2026-04-03' });
  const lookup = args => callTool(tools, 'memory_lookup', { query: '蓝线绕过竹架', ...args }, agent);
  assert.doesNotMatch(await lookup({ query: '燕尾纸鸢' }), /风筝/);
  const quotePage = await hitRoute(routes, 'diary', { query: '燕尾纸鸢' });
  assert.equal(quotePage.body.diary.moments[0].title, '风筝');
  assert.match(await lookup({}), /风筝/);
  await act({ action: 'archive', id });
  const file = path.join(dir, 'memories', 'memoir.md');
  const before = await stat(file);
  const date = story.at;
  const page = await hitRoute(routes, 'diary', { date, includeArchived: true });
  assert.equal(page.status, 200);
  assert.equal(page.body.diary.moments[0].archived, true);
  assert.doesNotMatch(JSON.stringify(page.body), /第二日独有标记/);
  assert.equal((await hitRoute(routes, 'diary', { date })).body.diary.moments.length, 0);
  assert.doesNotMatch(await lookup({}), /风筝/);
  assert.match(await lookup({ history: true }), /风筝/);
  assert.match(await lookup({ scope: 'memoir' }), /风筝/);
  assert.match(await callTool(tools, 'memory_lookup', { id }, agent), /已归档/);
  assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
  assert.equal((await hitRoute(routes, 'state', {})).body.memoir.archived, 1);
  assert.equal((await hitRoute(routes, 'diary', { date: 'x' })).status, 400);
  assert.equal((await hitRoute(routes, 'diary', {}, { method: 'GET' })).status, 405);
  assert.equal((await hitRoute(routes, 'diary', {}, { headers: { 'x-dsh-memory-client': '' } })).status, 403);
});

test('非所有者无法读取日记', async t => {
  const { routes } = await setupPlugin(t, { context: { connection: { admit: () => ({ peer: { principal: { kind: 'guest' } } }) } } });
  assert.equal((await hitRoute(routes, 'diary', { includeArchived: true })).status, 403);
});

test('普通问题不让已归档回忆挤占向量名额，历史问题走原融合和辅助重排路径', () => {
  const index = new VectorIndex({ dim: 2 });
  index.loaded = true;
  index.put('memoir', archived.id, '', [[1, 0]]);
  index.put('memoir', story.id, '', [[0.8, 0.6]]);
  assert.equal(index.search([1, 0], { topK: 1, accept: row => row.id !== archived.id })[0].id, story.id);
  for (const historyIntent of [true, false]) {
    const query = { primary: '远足', tokens: ['远足'], historyIntent };
    const corpus = { memoir: [archived] };
    const vectorHits = new Map([['memoir:' + archived.id, { sim: 0.98 }]]);
    const result = searchUnified({ query, corpus, options: { vectorHits, vectorFusion: true } });
    assert.equal(result.items.length, Number(historyIntent));
    assert.equal(buildSafeCandidatePool({ query, corpus, vectorHits }).pool.length, Number(historyIntent));
  }
});

test('真实 pre-step 路径校验回忆录向量，零字面重合、归档/恢复、更新后旧向量失效', async t => {
  let index;
  t.mock.method(EmbeddingClient.prototype, 'available', () => ({ ok: true }));
  t.mock.method(VectorIndex.prototype, 'load', async function () {
    index = this;
    this.loaded = true;
    return { ok: true };
  });
  const vector = new Float32Array(1024);
  vector[0] = 1;
  t.mock.method(EmbeddingClient.prototype, 'embedOne', async () => vector);
  const { workspace, tools, handlers } = await setupPlugin(t, { config: { embeddingEnabled: true, assistedEnabled: false } });
  await new Promise(resolve => setImmediate(resolve));
  const { agent } = fakeAgent({ cwd: workspace });
  const act = args => callTool(tools, 'memory_memoir', args, agent);
  const answer = await act({ action: 'add', title: story.title, course: story.course, at: story.at });
  const id = /mm-[a-f0-9]{8}/.exec(answer)[0];
  index.put('memoir', id, contentHash(story.title + '\n' + story.course), [vector], { status: 'historical' });
  const recall = async text => {
    const { agent } = fakeAgent({ cwd: workspace, id: 'test-' + text });
    const messages = [{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }];
    const result = await handlers.get('agent/pre-step')({ agent, messages }, async () => ({ messages }));
    return result.messages.filter(m => m.source?.kind === 'feiyu-memory-recall');
  };
  const hit = await recall('户外运动有哪些？');
  assert.equal(hit.length, 1);
  assert.match(hit[0].content[0].text, /蓝线绕过竹架/);
  assert.ok(hit[0].source.tokens <= 6000 && hit[0].source.bytes <= 24000 && hit[0].source.count <= 12);
  await act({ action: 'archive', id });
  assert.equal((await recall('适合春游的项目？')).length, 0);
  assert.equal((await recall('还记得上次的户外活动吗？')).length, 1);
  await act({ action: 'restore', id });
  assert.equal((await recall('春游活动安排')).length, 1);
  await act({ action: 'update', id, course: '换成彩带' });
  assert.equal((await recall('周末运动计划')).length, 0);
});

test('空库首条回忆可后台自动建索引，归档后仍可从磁盘索引回查原话', async t => {
  const v = Array(1024).fill(0);
  v[0] = 1;
  t.mock.method(EmbeddingClient.prototype, 'available', () => ({ ok: true }));
  t.mock.method(EmbeddingClient.prototype, 'embedBatch', async texts => ({ vectors: texts.map(() => v) }));
  const { workspace, dir, tools } = await setupPlugin(t, { config: { embeddingEnabled: true, deepEnabled: false } });
  const { agent } = fakeAgent({ cwd: workspace });
  const act = args => callTool(tools, 'memory_memoir', args, agent);
  const answer = await act({ action: 'add', title: story.title, course: story.course, quote: '燕尾纸鸢' });
  const id = /mm-[a-f0-9]{8}/.exec(answer)[0];
  await act({ action: 'archive', id });
  const index = new VectorIndex({ dir: path.join(dir, 'memories', 'vectors', 'bge-m3-onnx-int8') });
  const ready = await waitFor(async () => {
    try { await stat(index.manifestPath); return true; } catch { return false; }
  }, 6000);
  assert.ok(ready);
  assert.ok((await index.load()).ok);
  assert.ok(index.has('memoir', id, contentHash('风筝\n蓝线绕过竹架\n燕尾纸鸢'), 'historical'));
});

test('历史清单里的越界文件名不会参与清理，已有同名快照不会被覆盖', async t => {
  const dir = await makeTempDir(t);
  const store = await new MemoirStore({ memoryDir: dir, keepVersions: 1 }).init();
  const marker = path.join(dir, 'marker.md');
  await writeFile(marker, 'untouched');
  await writeFile(store.historyIndexFile, JSON.stringify({ version: 1, files: [{ version: 1, file: '../marker.md' }] }));
  await store.add(story);
  assert.equal(await readFile(marker, 'utf8'), 'untouched');
  const original = await readFile(store.file, 'utf8');
  const version = path.join(store.historyDir, '0003.md');
  await writeFile(version, 'older snapshot');
  await assert.rejects(store.add({ title: '试飞' }), { code: 'EEXIST' });
  assert.equal(await readFile(version, 'utf8'), 'older snapshot');
  assert.equal(await readFile(store.file, 'utf8'), original);
});

test('时间线识别完整日期、星期与时区，缺年和范围保持待定，原时间可搜索', () => {
  const entries = [
    '2026年12月24日 平安夜', '2026.12.24（星期四）', '2026-12-24 下午', '2026年12月24日9:08',
    '2026-12-23T16:00:00Z', '2026/12/24 23:58:01+0800', '12月24日 平安夜', '对话中的近期',
    '2026-12-22 至 2026-12-24', '2026年12月24日到25日', '2025-02-29', '2026-12-23T25:61:64Z',
  ].map((at, i) => ({ ...story, at, id: 'mm-' + String(i).padStart(8, '0') }));
  const page = readDiary(entries);
  assert.equal(page.date, '2026-12-24');
  assert.deepEqual(page.moments.map(m => m.clock), ['00:00', '09:08', '23:58', '', '', '']);
  assert.equal(readDiary(entries, { date: 'undated' }).moments.length, 6);
  assert.equal(readDiary(entries, { date: 'undated', query: '平安夜' }).moments[0].at, '12月24日 平安夜');
});

test('混合日期取最近 400 条、30 条时不被未知日期或早期中文日期挤占，不重写文件', async t => {
  const store = await new MemoirStore({ memoryDir: await makeTempDir(t) }).init();
  const dated = Array.from({ length: 400 }, (_, i) => ({
    ...story, at: new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(), id: 'mm-' + String(i).padStart(8,'0'),
  }));
  const before = renderMemoir([...dated,
    { ...story, id: 'mm-aaaa0001', at: '2026年1月1日' },
    { ...story, id: 'mm-aaaa0002', at: '对话中的近期' },
    { ...story, id: 'mm-aaaa0003', at: '12月24日 平安夜' },
    { ...story, id: 'mm-aaaa0004', at: '2026年2月1日 14:40' },
  ]);
  await writeFile(store.file, before);
  const rows = await store.list();
  assert.equal(rows.length, 404);
  assert.equal(rows.at(-1).id, 'mm-aaaa0004');
  assert.equal(rows.at(-400).id, dated[1].id);
  assert.equal(rows.at(-30).id, dated[371].id);
  assert.equal(await readFile(store.file, 'utf8'), before);
});

test('没有启用回忆召回时，日记仍供本人阅读，不进入聊天搜索', async t => {
  const { tools, workspace, routes } = await setupPlugin(t, { config: { memoirEnabled: false } });
  const { agent } = fakeAgent({ cwd: workspace });
  await callTool(tools, 'memory_memoir', { action: 'add', title: story.title, course: story.course, at: story.at }, agent);
  const result = await callTool(tools, 'memory_lookup', { query: story.course, scope: 'memoir', history: true }, agent);
  assert.doesNotMatch(result, /风筝/);
  assert.equal((await hitRoute(routes, 'diary', {})).body.diary.moments[0].title, story.title);
});

test('Deep 新增批次不发送整本共同日记，保留全部 412 条记录', async t => {
  const memoryDir = await makeTempDir(t);
  const store = new MemoryStore({ memoryDir });
  await store.init();
  const memoir = await new MemoirStore({ memoryDir }).init();
  const records = Array.from({ length: 410 }, (_, i) => ({
    ...story, id: 'mm-' + String(i).padStart(8, '0'), at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));
  await writeFile(memoir.file, renderMemoir([...records, { ...story, at: '对话中' }, { ...archived, id: 'mm-abcdef99' }]));
  const calls = [];
  const curator = { async callLlm(_system, text, _budget, purpose) {
    calls.push({ purpose, ids: text.match(/mm-[a-f0-9]{8}/g) ?? [] });
    return { text: '{"noChanges":true}', requests: 1, finishKind: 'completed' };
  } };
  const deep = new DeepMemoryService({ store, memoir, curator, config: { memoirMaxItems: 400, deepConsolidationEnabled: true } });
  await deep.init();
  await deep.dueConsolidation();
  for (let i=0;i<15;i++) await store.add({content: '观察记录编号 '+i+'，园中有新花开放', category: 'identity.preference'});
  const result = await deep.runConsolidation('batch');
  assert.equal(result.ok, true);
  assert.equal(result.run.size, 15);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].ids, []);
  assert.equal((await memoir.list({ includeArchived: true })).length, 412);
});

test('同一存储实例串行保存并发新增，不丢片段、不重复写入', async t => {
  const store = await new MemoirStore({ memoryDir: await makeTempDir(t) }).init();
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => store.add({ ...story, title: '小溪' + (i % 36) })));
  assert.equal(results.filter(r => r.created).length, 36);
  assert.equal(results.filter(r => r.duplicate).length, 4);
  const reopened = new MemoirStore({ memoryDir: store.memoryDir });
  assert.equal((await reopened.list()).length, 36);
  assert.equal((await reopened.history(50)).length, 30);
});

test('晚间和时段加时分归入明确日期，保留原文且不编造缺失时刻', () => {
  for (const [at, day, clock] of [
    ['2026-12-22 晚间', '2026-12-22', ''],
    ['2026年12月20日 下午 15:30', '2026-12-20', '15:30'],
    ['2026年12月20日 下午3:30', '2026-12-20', '15:30'],
    ['2026/12/20（星期日） 晚间 8:30', '2026-12-20', '20:30'],
    ['2026年12月20日早上8:30', '2026-12-20', '08:30'],
    ['2026-12-20 夜间 23:10Z', '2026-12-21', '07:10'],
    ['2026-12-22 上午 15:30', '2026-12-22', ''],
    ['2026-12-22 深夜 1:30', '2026-12-22', ''],
    ['2026-12-22 晚间 12:30', '2026-12-22', ''],
  ]) {
    const page = readDiary([Object.freeze({ ...story, at })], { query: at });
    assert.equal(page.date, day, at);
    assert.equal(page.moments[0].clock, clock, at);
    assert.equal(page.moments[0].at, at);
  }
});

test('时段不能给缺年、范围、多日期或无效时刻补出日期', () => {
  for (const at of ['12月24日 平安夜', '对话中的近期', '2026年2月29日 晚间', '2026-12-20 晚间至22日',
    '2026-12-20 晚间 2026-12-21', '2026年12月20日 下午 15:30-16:30', '2026-12-20 下午25:00',
    '2026-12-20 上午 08:30-10:30', '2026-12-20 下午 明天15:30', '2026-12-20 下午15:30 至 16:30']) {
    assert.equal(readDiary([{ ...story, at }]).date, 'undated', at);
  }
});
