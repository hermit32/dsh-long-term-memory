/**
 * 子代理 B 补充测试 · A 引用校验缺口
 *
 * 既有 test/citation-archive.test.js 已覆盖：50 活跃 + 81 归档自动综合/手动保存/按段遗忘/Dreaming 恢复、
 * 虚构与已删活跃来源拒绝、锁定/冲突/遗忘保护、_assertSummaryAllowed 等价性与读取次数。
 * 本文件补：
 *   A-1 「归档层软删除」在四道防线上的拒绝与恢复后放行（_assertSummaryAllowed / updateLongTerm /
 *       writeSummary / forgetLongTermBlock），以及锁定块内引用合法归档不被误拒；
 *   A-2 自动综合（Curator 第一道校验）对「已软删除归档引用」的拒绝与旧摘要保留；
 *   A-3 历史版本回滚（rollbackSummary）对合法归档引用放行、对已删归档引用拒绝。
 * 运行：node --test test/subagent-b-citation.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { CuratorService } from '../lib/curator.js';
import { makeTempDir, fixedNow, sequenceIds } from './helpers.js';

const WORKSPACE = 'C:\\memory-workspace';

async function setup(t) {
  const dir = await makeTempDir(t);
  const memoryDir = path.join(dir, 'memories');
  const store = new MemoryStore({ memoryDir, idFactory: sequenceIds(), now: fixedNow(), maxActiveMemories: 500, rawArchiveMaxBytes: 900000 });
  await store.init();
  return { dir, memoryDir, store };
}

async function seed(store) {
  const active = [];
  for (let index = 1; index <= 3; index += 1) {
    active.push(await store.add({ content: `活跃事实 ${index}：用户偏好合成测试第 ${index} 项。`, summary: `活跃事实 ${index}`, tags: ['合成'] }));
  }
  const archived = [];
  for (let index = 1; index <= 4; index += 1) {
    const entry = await store.add({ content: `冷库正文标记A${index}：已经归档的第 ${index} 段经历。`, summary: `归档事实 ${index}`, tags: ['合成', '归档'] });
    await store.archiveActive(entry.id, '测试归档');
    archived.push(entry);
  }
  return { active, archived };
}

const cite = (entries) => entries.map((entry) => `- ${entry.summary}。[${entry.id}]`).join('\n');

function makeCurator(store, generate) {
  return new CuratorService({
    store,
    sessionQuery: { async listSessions() { return []; }, async readSession() { throw new Error('no sessions'); } },
    llm: { generate },
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    privateWorkspace: WORKSPACE,
    config: { curatorEnabled: true, curatorBackfill: true, longTermMode: 'apply', autoSummary: true, scopeMaxBytes: 12000, scopeMaxTokens: 4000 },
  });
}

test('A-1 归档层软删除：四道防线均拒绝且点名该 ID；恢复后重新放行；锁定块内引用合法归档不误拒', async (t) => {
  const { store } = await setup(t);
  const { active, archived } = await seed(store);
  const victim = archived[0];
  const body = ['# 示例长期记忆', '', '## 活跃', cite(active), '', '## 归档', cite(archived)].join('\n');
  await store.writeSummary(body, { mode: 'auto' });

  // 归档层软删除（archive 文件中的 status=deleted；不出现在 listAll(true,false)）
  await store.forget(victim.id, '测试删除归档条目');
  assert.equal((await store.get(victim.id))?.status, 'deleted');
  assert.equal((await store.listAll(true, false)).some((entry) => entry.id === victim.id), false);
  assert.equal((await store.listAll(true, true)).some((entry) => entry.id === victim.id), true, '软删除记录仍可被恢复路径读到');

  // 防线 1：最终写入防线 _assertSummaryAllowed
  await assert.rejects(
    () => store._assertSummaryAllowed(body),
    (error) => error.code === 'SUMMARY_REFERENCES_DELETED' && error.memoryIds.includes(victim.id),
  );
  // 防线 2：手动保存（第一道 validateLongTermSummary 用 listAll(true,false)）
  await assert.rejects(
    () => store.updateLongTerm({ text: body, protectChanged: false }),
    (error) => error.code === 'SUMMARY_BAD_CITATION' && error.memoryIds.includes(victim.id),
  );
  // 防线 3：writeSummary 直接写入
  await assert.rejects(
    () => store.writeSummary(body, { mode: 'auto' }),
    (error) => error.code === 'SUMMARY_REFERENCES_DELETED' && error.memoryIds.includes(victim.id),
  );
  // 防线 4：按段遗忘——剩余摘要仍引用已删归档时拒绝（不得写出带失效引用的新版本）
  const before = await store.readSummary();
  await assert.rejects(
    () => store.forgetLongTermBlock({ text: `- ${active[0].summary}。[${active[0].id}]`, reason: '测试' }),
    (error) => error.code === 'SUMMARY_BAD_CITATION' && error.memoryIds.includes(victim.id),
  );
  assert.equal(await store.readSummary(), before, '被拒绝的写入不落盘');

  // 恢复归档条目 → 四道防线全部放行
  await store.restore(victim.id);
  await store._assertSummaryAllowed(body);
  const saved = await store.updateLongTerm({ text: `${body}\n- 恢复后补充。`, protectChanged: false });
  assert.equal(saved.changed, true);

  // 锁定块内引用合法归档：锁定块逐字保留且不被引用校验误拒
  const locked = [
    '# 示例长期记忆',
    `<!-- feiyu-lock:start id="lk-abcdef12" -->`,
    `- 锁定内容：用户经历过归档事件。[${archived[1].id}]`,
    '<!-- feiyu-lock:end -->',
    '',
    `- 活跃引用。[${active[0].id}]`,
  ].join('\n');
  const lockedSaved = await store.updateLongTerm({ text: locked, protectChanged: false });
  assert.equal(lockedSaved.changed, true);
  const current = await store.readSummary();
  await assert.rejects(
    () => store.updateLongTerm({ text: current.replace('用户经历过归档事件', '用户没有经历过') }),
    (error) => String(error.code ?? '').startsWith('SUMMARY_LOCK'),
    '锁定块内容被改写仍被拒绝（归档引用不削弱锁定保护）',
  );
});

test('A-2 自动综合：模型输出引用已软删除的归档条目 → 第一道校验拒绝，旧摘要与版本保持不变', async (t) => {
  const { store } = await setup(t);
  const { active, archived } = await seed(store);
  const good = ['# 示例长期记忆', '', '## 活跃', cite(active), '', '## 归档', cite(archived)].join('\n');
  await store.writeSummary(good, { mode: 'auto' });
  const metaBefore = await store.summaryMeta();
  const victim = archived[2];
  await store.forget(victim.id, '测试删除归档条目');

  let longTermCalls = 0;
  const curator = makeCurator(store, async ({ system }) => {
    if (!String(system).includes('长期记忆策展人')) return '{"operations":[],"needsConfirmation":[]}';
    longTermCalls += 1;
    // 模型原样保留底稿（含已软删除的归档引用）
    return good;
  });
  await curator.init();
  // 先用新增一条活跃记忆制造“有变化”，确保不是因为 source-unchanged 跳过
  const fresh = await store.add({ content: '用户最近开始喜欢爵士乐。', summary: '偏好爵士', tags: ['偏好'] });
  const rejected = await curator.synthesizeLongTerm('manual').then(() => null, (error) => error);
  assert.ok(rejected, '应拒绝');
  assert.equal(longTermCalls, 1, '模型确实被调用了一次（不是被跳过）');
  assert.equal(rejected.code, 'SUMMARY_BAD_CITATION', `第一道校验应以 BAD_CITATION 拒绝已删归档引用，实际 ${rejected.code}`);
  assert.deepEqual(rejected.memoryIds, [victim.id]);
  assert.equal(await store.readSummary(), good, '旧摘要原样保留');
  const metaAfter = await store.summaryMeta();
  assert.equal(metaAfter.summaryVersion, metaBefore.summaryVersion, '版本不推进');
  assert.equal(curator.state.longTerm.synthesizedAt, null);
  assert.ok(fresh.id);
});

test('A-3 历史版本回滚：引用合法归档的历史版本可回滚；该归档条目软删除后回滚被拒绝且当前版本不变', async (t) => {
  const { store } = await setup(t);
  const { active, archived } = await seed(store);
  const v1 = ['# 示例长期记忆', '', '## 归档引用版本', cite([archived[0], archived[1]])].join('\n');
  await store.writeSummary(v1, { mode: 'auto' });
  await store.writeSummary('# 示例长期记忆\n\n- 第二版：不含引用。', { mode: 'auto' });
  const versions = await store.listSummaryVersions();
  assert.ok(versions.length >= 1);
  const target = versions[0].replace(/\.md$/i, '');

  // 合法归档引用 → 回滚成功
  const rolled = await store.rollbackSummary(target);
  assert.equal(rolled.changed, true);
  assert.match(await store.readSummary(), new RegExp(archived[0].id));

  // 写出新版本后，软删除归档条目，再回滚到旧版本 → 拒绝
  const third = '# 示例长期记忆\n\n- 第三版：不含引用。';
  await store.writeSummary(third, { mode: 'auto' });
  await store.forget(archived[0].id, '测试删除归档条目');
  await assert.rejects(
    () => store.rollbackSummary(target),
    (error) => error.code === 'SUMMARY_REFERENCES_DELETED' && error.memoryIds.includes(archived[0].id),
  );
  assert.equal(await store.readSummary(), third, '当前版本不被失败回滚覆盖');
  assert.equal((await store.stats()).summaryMode, 'auto', '失败回滚不改变模式');
  // 去掉已删引用后的等价版本可通过 writeSummary 的最终防线（活跃与合法归档仍可引用）
  const cleaned = ['# 示例长期记忆', '', '## 归档引用版本', cite([archived[1], archived[2]])].join('\n');
  const ok = await store.writeSummary(cleaned, { mode: 'auto' });
  assert.equal(ok.changed, true);
  assert.equal(active.length, 3);
});
