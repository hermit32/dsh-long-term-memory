/**
 * 2.4.2 阶段一：长期摘要引用校验统一为「活跃 + 未删除的合法归档」。
 *
 * 复现 2.4.1 故障：长期摘要引用的短期记忆已正常转入冷库后，自动综合 / 手动保存 /
 * 按段遗忘 / Dreaming 恢复四处校验只认可活跃层，整份摘要被 SUMMARY_BAD_CITATION 拒绝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { CuratorService } from '../lib/curator.js';
import { FloatingCore } from '../lib/core.js';
import { DreamingService } from '../lib/dreaming.js';
import { makeTempDir, fixedNow, sequenceIds } from './helpers.js';

const WORKSPACE = 'C:\\memory-workspace';
const ACTIVE_COUNT = 50;
const ARCHIVE_COUNT = 81;

async function setup(t) {
  const dir = await makeTempDir(t);
  const memoryDir = path.join(dir, 'memories');
  const store = new MemoryStore({ memoryDir, idFactory: sequenceIds(), now: fixedNow(), maxActiveMemories: 500, rawArchiveMaxBytes: 900000 });
  await store.init();
  return { dir, memoryDir, store };
}

/** 50 条活跃 + 81 条随后归档的合成记忆；正文带可识别标记，便于断言冷库正文没有进入模型输入。 */
async function seedCitable(store) {
  const active = [];
  const archived = [];
  for (let index = 1; index <= ACTIVE_COUNT; index += 1) {
    active.push(await store.add({
      content: `活跃事实 ${index}：用户偏好合成测试第 ${index} 项。`,
      summary: `活跃事实 ${index}`,
      tags: ['合成', '活跃'],
    }));
  }
  for (let index = 1; index <= ARCHIVE_COUNT; index += 1) {
    const entry = await store.add({
      content: `冷库正文标记A${index}：这是已经归档的第 ${index} 段经历，正文不应进入模型输入。`,
      summary: `归档事实 ${index}`,
      tags: ['合成', '归档'],
    });
    await store.archiveActive(entry.id, '测试归档');
    archived.push(entry);
  }
  const personal = await addPersonal(store);
  return { active, archived, personal };
}

/** 一条明确属于人物偏好的活跃记忆，用于确认活跃层材料仍进入模型输入。 */
async function addPersonal(store) {
  return store.add({ content: '用户偏好慢节奏的钢琴曲，睡前尤其如此。', summary: '偏好：慢节奏钢琴曲', tags: ['偏好', '人物'], importance: 2 });
}

function summaryOf(active, archived, { extraLines = [], heading = '# 示例长期记忆' } = {}) {
  const lines = [heading, '', '## 活跃事实'];
  for (const entry of active) lines.push(`- ${entry.summary}。[${entry.id}]`);
  lines.push('', '## 归档事实');
  for (const entry of archived) lines.push(`- ${entry.summary}（历史）。[${entry.id}]`);
  if (extraLines.length > 0) lines.push('', ...extraLines);
  return lines.join('\n');
}

function makeCurator(store, generate, overrides = {}) {
  return new CuratorService({
    store,
    sessionQuery: { async listSessions() { return []; }, async readSession() { throw new Error('no sessions'); } },
    llm: { generate },
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    privateWorkspace: WORKSPACE,
    config: {
      curatorEnabled: true,
      curatorBackfill: true,
      longTermMode: 'apply',
      autoSummary: true,
      scopeMaxBytes: 12000,
      scopeMaxTokens: 4000,
      ...overrides,
    },
  });
}

test('自动综合：81 个合法归档引用 + 50 个活跃引用通过校验，冷库正文不进入模型输入', async (t) => {
  const { store } = await setup(t);
  const { active, archived, personal } = await seedCitable(store);
  const body = summaryOf(active, archived, { extraLines: [`- ${personal.summary}。[${personal.id}]`] });
  await store.writeSummary(body, { mode: 'auto' });
  const metaBefore = await store.summaryMeta();
  let captured = '';
  let longTermCalls = 0;
  const curator = makeCurator(store, async ({ system, text, messages }) => {
    if (!String(system).includes('长期记忆策展人')) return '{"operations":[],"needsConfirmation":[]}';
    longTermCalls += 1;
    // _callLlm 把用户材料放在 messages[0].content[0].text（兼容直接传 text 的假接口）。
    captured = String(messages?.[0]?.content?.[0]?.text ?? text ?? '');
    // 模拟模型原样保留底稿（含 81 个归档引用）。
    return body;
  });
  await curator.init();
  const result = await curator.synthesizeLongTerm('manual');
  assert.equal(longTermCalls, 1);
  assert.equal(result.applied, true, `应成功写入，实际：${JSON.stringify(result)}`);
  const metaAfter = await store.summaryMeta();
  assert.ok(metaAfter.summaryVersion > metaBefore.summaryVersion, '摘要版本应推进');
  assert.equal(curator.state.longTerm.lastError, '');
  assert.ok(curator.state.longTerm.synthesizedAt);

  // 冷库只用于校验来源：归档正文不得进入模型输入；活跃层仍是本次材料（变化正文或目录）。
  for (const entry of archived) {
    assert.equal(captured.includes(entry.content), false, `冷库正文进入模型输入：${entry.id}`);
  }
  assert.ok(captured.includes('钢琴曲'), '活跃层的人物偏好变化应作为材料进入输入');
  assert.equal((await store.listArchived()).filter((entry) => entry.status !== 'deleted').length, ARCHIVE_COUNT, '校验不改变冷库');
});

test('手动保存：合法归档引用可保存；虚构、已删除来源继续拒绝；恢复后再次合法', async (t) => {
  const { store } = await setup(t);
  const { active, archived } = await seedCitable(store);
  await store.writeSummary(summaryOf(active, archived), { mode: 'auto' });

  // 1) 原样保存（含 81 个归档引用）；protectChanged=false 避免改动段落被自动加锁干扰后续用例
  const saved = await store.updateLongTerm({ text: summaryOf(active, archived, { extraLines: ['- 手动补充的一行。'] }), protectChanged: false });
  assert.equal(saved.changed, true);

  // 2) 虚构来源
  await assert.rejects(
    () => store.updateLongTerm({ text: `${summaryOf(active, archived)}\n- 虚构来源 [mem-ffffffff]`, protectChanged: false }),
    (error) => error.code === 'SUMMARY_BAD_CITATION' && error.memoryIds.includes('mem-ffffffff'),
  );

  // 3) 已删除的活跃来源
  const victim = active[0];
  await store.forget(victim.id, '测试删除');
  await assert.rejects(
    () => store.updateLongTerm({ text: summaryOf(active, archived), protectChanged: false }),
    (error) => error.code === 'SUMMARY_BAD_CITATION' && error.memoryIds.includes(victim.id),
  );
  await assert.rejects(
    () => store.writeSummary(summaryOf(active, archived), { mode: 'auto' }),
    (error) => error.code === 'SUMMARY_REFERENCES_DELETED' && error.memoryIds.includes(victim.id),
  );

  // 4) 恢复后引用重新合法
  await store.restore(victim.id);
  const restored = await store.updateLongTerm({ text: summaryOf(active, archived), protectChanged: false });
  assert.equal(restored.changed, true);
});

test('按段遗忘：只删除目标段落，其余含归档引用的段落保留', async (t) => {
  const { store } = await setup(t);
  const { active, archived } = await seedCitable(store);
  const target = '- 这是一段与任何记忆无关的待遗忘文字。';
  await store.writeSummary(summaryOf(active, archived, { extraLines: [target] }), { mode: 'auto' });
  const result = await store.forgetLongTermBlock({ text: target, reason: '测试按段遗忘' });
  assert.equal(result.changed, true);
  const after = await store.readSummary();
  assert.equal(after.includes(target), false);
  assert.equal((after.match(/\[mem-/g) ?? []).length, ACTIVE_COUNT + ARCHIVE_COUNT, '其余引用段落应完整保留');
  assert.ok((await store.longTermForgotten()).some((item) => String(item.content ?? item.text ?? '').includes('待遗忘文字')));
});

test('保护继续生效：锁定块缺失、版本冲突、遗忘内容回流均被拒绝', async (t) => {
  const { store } = await setup(t);
  const { active, archived } = await seedCitable(store);
  const forgottenLine = '- 旧说法：用户讨厌合成测试，以后不要再提。';
  const locked = [
    '# 示例长期记忆',
    '<!-- feiyu-lock:start id="lk-abcdef12" -->',
    `- 锁定内容：用户喜欢合成测试。[${active[1].id}]`,
    '<!-- feiyu-lock:end -->',
    '',
    '## 归档事实',
    `- ${archived[0].summary}（历史）。[${archived[0].id}]`,
    forgottenLine,
  ].join('\n');
  await store.writeSummary(locked, { mode: 'auto' });
  const current = await store.readSummary();
  const meta = await store.summaryMeta();

  // 锁定块被删除 → 拒绝
  await assert.rejects(
    () => store.updateLongTerm({ text: `# 示例长期记忆\n\n- 没有锁定块的新版本。[${archived[0].id}]` }),
    (error) => String(error.code ?? '').startsWith('SUMMARY_LOCK'),
  );
  // 锁定内容被改写 → 拒绝
  await assert.rejects(
    () => store.updateLongTerm({ text: current.replace('用户喜欢合成测试', '用户讨厌合成测试') }),
    (error) => String(error.code ?? '').startsWith('SUMMARY_LOCK'),
  );
  // 版本冲突 → 拒绝
  await assert.rejects(
    () => store.updateLongTerm({ text: current, expectedHash: 'f'.repeat(64) }),
    (error) => error.code === 'SUMMARY_CONFLICT',
  );
  assert.equal(await store.readSummary(), current, '被拒绝的写入不得落盘');
  assert.equal((await store.summaryMeta()).hash, meta.hash);

  // 遗忘保护：按段遗忘后，自动综合若把被遗忘段落带回 → 拒绝，旧摘要保留。
  // 注：此处用不含引用的段落。含 [mem-...] 引用的被遗忘段落经 hideLongTermCitations 改写为注释后，
  // 与遗忘清单的逐字比对会失配——这是 2.4.1 既有边界，本轮只记录（见已知问题），不扩大修改范围。
  await store.forgetLongTermBlock({ text: forgottenLine, reason: '测试遗忘' });
  const scrubbed = await store.readSummary();
  assert.equal(scrubbed.includes('旧说法'), false);
  const curator = makeCurator(store, async ({ system }) => {
    if (!String(system).includes('长期记忆策展人')) return '{"operations":[],"needsConfirmation":[]}';
    // 模型保留锁定块，但把被遗忘的段落重新写回
    return `${scrubbed}\n${forgottenLine}`;
  });
  await curator.init();
  await assert.rejects(() => curator.synthesizeLongTerm('manual'), (error) => error.code === 'SUMMARY_FORGOTTEN_REINTRODUCED');
  assert.equal(await store.readSummary(), scrubbed, '自动综合被拒绝时保留旧摘要');
  assert.equal(curator.state.longTerm.synthesizedAt, null);
});

test('Dreaming 恢复长期摘要：引用合法归档的快照可以恢复，引用已删除来源的快照拒绝', async (t) => {
  const { memoryDir, store } = await setup(t);
  const { active, archived } = await seedCitable(store);
  const core = new FloatingCore({ memoryDir, now: fixedNow(), maxItems: 10 });
  await core.init();
  await store.writeSummary(summaryOf(active, archived), { mode: 'auto' });
  const calls = [];
  const curator = {
    async callLlm(system, text, maxTokens, purpose) {
      calls.push({ purpose });
      return { text: JSON.stringify({ core: [{ op: 'add', title: '合成核心', body: '与长期记忆无关的核心内容。', sources: [active[0].id, active[1].id] }], promotions: [], needsConfirmation: [] }) };
    },
    async synthesizeLongTerm() { return { skipped: true, reason: 'test' }; },
  };
  const dreaming = new DreamingService({
    store, core, curator, memoryDir, now: fixedNow(),
    config: { dreamingEnabled: true, dreamingRunsPerDay: 5, dreamingCooldownMs: 0, coreMaxItems: 10, coreItemMaxBytes: 600, coreMinSources: 2, dreamingMaxOutputTokens: 3000 },
    privateWorkspace: WORKSPACE,
  });
  await dreaming.init();
  const result = await dreaming.runOnce('test', { force: true });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);

  // 快照摘要引用合法归档 → 恢复成功
  await store.writeSummary('# 示例长期记忆\n\n- 临时改写。', { mode: 'auto' });
  const reverted = await dreaming.revertRun(result.runId, { summary: true });
  assert.equal(reverted.reverted, true);
  assert.equal(reverted.summaryReverted, true);
  assert.match(await store.readSummary(), new RegExp(archived[0].id));

  // 快照摘要引用已删除来源 → 拒绝
  await store.forget(archived[5].id, '测试删除归档条目');
  await assert.rejects(() => dreaming.revertRun(result.runId, { summary: true }), /引用|删除/);
});

test('最终写入防线：单次读取与旧逐 ID 实现等价，读取次数从 2×ID+2 降为 2', async (t) => {
  const { store } = await setup(t);
  const { active, archived } = await seedCitable(store);
  const deletedActive = active[ACTIVE_COUNT - 1];
  await store.forget(deletedActive.id, '测试删除');
  const valid = [...active.slice(0, ACTIVE_COUNT - 1), ...archived];
  const bodies = {
    allValid: valid.map((entry) => `- ${entry.id}`).join('\n'),
    missing: `- ${valid[0].id}\n- mem-ffffffff`,
    deletedActive: `- ${valid[0].id}\n- ${deletedActive.id}`,
    deletedArchived: (() => {
      const victim = archived[0];
      return `- ${valid[1].id}\n- ${victim.id}`;
    })(),
    noCitation: '- 没有任何引用的一行。',
  };
  // 归档层软删除一条，覆盖「归档已删除」分支
  const archivedVictim = archived[ARCHIVE_COUNT - 1];
  await store.forget(archivedVictim.id, '测试删除归档条目');
  bodies.deletedArchived = `- ${valid[1].id}\n- ${archivedVictim.id}`;

  /** 旧实现（2.4.1）的判定逻辑，用于等价性对照。 */
  const legacyConflicts = async (body) => {
    const conflicts = new Set();
    const ids = new Set([...String(body).matchAll(/\bmem-[0-9a-f]{8}\b/g)].map((match) => match[0]));
    for (const id of ids) {
      const entry = await store.get(id, true);
      if (!entry || entry.status === 'deleted') conflicts.add(id);
    }
    for (const entry of await store.listDeleted()) {
      const phrase = String(entry.summary ?? '').split(/\r?\n/)[0].replace(/\s+/g, ' ').trim().slice(0, 80);
      if (phrase.length >= 8 && String(body).includes(phrase)) conflicts.add(entry.id);
    }
    return conflicts;
  };
  const conflictsOf = async (body) => {
    try {
      await store._assertSummaryAllowed(body);
      return new Set();
    } catch (error) {
      assert.equal(error.code, 'SUMMARY_REFERENCES_DELETED');
      return new Set(error.memoryIds);
    }
  };

  // 读取计数：旧实现 = 2 × 引用数 + 2；新实现 = 2（raw + archive 各一次）
  let rawReads = 0;
  let archiveReads = 0;
  const originalRaw = store.listRaw.bind(store);
  const originalArchived = store.listArchived.bind(store);
  store.listRaw = async () => { rawReads += 1; return originalRaw(); };
  store.listArchived = async () => { archiveReads += 1; return originalArchived(); };
  try {
    for (const [name, body] of Object.entries(bodies)) {
      rawReads = 0;
      archiveReads = 0;
      const expected = await legacyConflicts(body);
      const legacyRaw = rawReads;
      const legacyArchive = archiveReads;
      rawReads = 0;
      archiveReads = 0;
      const actual = await conflictsOf(body);
      const citationCount = new Set([...String(body).matchAll(/\bmem-[0-9a-f]{8}\b/g)].map((match) => match[0])).size;
      assert.deepEqual([...actual].sort(), [...expected].sort(), `${name}：冲突集合应与旧实现一致`);
      if (citationCount > 0) {
        assert.equal(rawReads, 1, `${name}：新实现应只读 raw 一次（旧实现 ${legacyRaw} 次）`);
        assert.equal(archiveReads, 1, `${name}：新实现应只读 archive 一次（旧实现 ${legacyArchive} 次）`);
      }
    }
    // 131 个引用的场景：旧实现 2×131+2=264 次解析，新实现 2 次。
    const big = bodies.allValid;
    rawReads = 0; archiveReads = 0;
    await conflictsOf(big);
    const bigReads = rawReads + archiveReads;
    rawReads = 0; archiveReads = 0;
    await legacyConflicts(big);
    const legacyBigReads = rawReads + archiveReads;
    assert.equal(bigReads, 2);
    assert.ok(legacyBigReads >= 2 * 130, `旧实现读取次数应不少于 2×引用数（实际 ${legacyBigReads}）`);
  } finally {
    store.listRaw = originalRaw;
    store.listArchived = originalArchived;
  }
});
