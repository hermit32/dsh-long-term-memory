import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { extractTurns, splitCuratorJob, buildCuratorInput } from '../lib/curator.js';
import { extractDeepTurns, splitDeepSlice, buildExtractInput } from '../lib/deepmem.js';
import {
  extractSessionUnits, buildChunks, validateChunkOutput,
  sanitizeForModel, EXTRACT_SYSTEM_PROMPT, categoryForKind,
} from '../lib/rebuild-core.js';
import { prepareRebuildPlan, runRebuild } from '../scripts/rebuild-history.mjs';

function userEvent(seq, turn, text, source = { kind: 'user' }) {
  return { type: 'user/message', seq, time: 1000 + seq, data: { turn, source, content: [{ type: 'text', text }] } };
}

function assistantEvent(seq, turn, text) {
  return { type: 'assistant/message', seq, time: 1000 + seq, data: { turn, message: { content: [{ type: 'text', text }] } } };
}

test('2C4 Curator 过滤注入消息并按 turn/start 正确归属，长消息不截断', () => {
  const longText = `用户真实长发言。${'内容'.repeat(3000)}`;
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 5 } },
    userEvent(2, 5, '【记忆快照】这是注入，不是用户发言', { kind: 'feiyu-memory' }),
    userEvent(3, 5, '引用通知，不是用户发言', { kind: 'plugin:dsh-im', form: 'notice' }),
    { type: 'user/message', seq: 4, time: 1004, data: { content: [{ type: 'text', text: longText }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 5, time: 1005, data: { message: { content: [{ type: 'text', text: '收到。' }] } } },
    { type: 'turn/end', seq: 6, time: 1006, data: { turn: 5, reason: { kind: 'completed' } } },
  ];
  const turns = extractTurns(events);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turn, 5);
  assert.equal(turns[0].messages.length, 2);
  assert.equal(turns[0].messages[0].role, 'user');
  assert.equal(turns[0].messages[0].text.length, longText.length);
  assert.ok(!turns[0].text.includes('记忆快照'));
  assert.ok(!turns[0].text.includes('引用通知'));
});

test('2C4 Deep 提取过滤 plugin:dsh-im 通知，回合号不再 +1', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 9 } },
    userEvent(2, 9, '微信引用通知', { kind: 'plugin:dsh-im', form: 'notice' }),
    userEvent(3, 9, '真实用户发言'),
    assistantEvent(4, 9, '回复'),
    { type: 'turn/end', seq: 5, time: 1005, data: { turn: 9, reason: { kind: 'completed' } } },
  ];
  const turns = extractDeepTurns(events);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].turn, 9);
  assert.ok(turns[0].messages.some((message) => message.text === '真实用户发言'));
  assert.ok(!turns[0].messages.some((message) => message.text === '微信引用通知'));
});

test('2C4 长消息分块保留全部正文且每个 Curator 分块可被 buildCuratorInput 接收', () => {
  const longText = `长消息开头。${'甲乙丙丁戊己庚辛壬癸'.repeat(700)}长消息结尾。`;
  const turn = { turn: 7, startSeq: 10, endSeq: 12, messages: [{ role: 'user', seq: 10, text: longText }, { role: 'assistant', seq: 12, text: '收到。' }] };
  const job = { sessionId: 'session-long', header: { id: 'session-long', createdAt: 1 }, turns: [turn], fromTurn: 7, toTurn: 7, fromSeq: 10, toSeq: 12 };
  const parts = splitCuratorJob(job, { curatorBatchTokens: 6000, curatorMaxTokens: 12000 });
  assert.ok(parts.length > 1);
  const joined = parts.flatMap((part) => part.turns).flatMap((item) => item.messages).filter((message) => message.role === 'user').map((message) => message.text).join('');
  assert.equal(joined, longText);
  for (const part of parts) {
    const input = buildCuratorInput({ jobs: [part], memories: [], curatorMaxBytes: 64000, curatorMaxTokens: 12000 });
    assert.equal(input.truncated, false);
    assert.equal(input.jobs.length, 1);
  }
});

test('2C4 Deep 长消息分块保留全部正文，buildExtractInput 不再按 2600 字符截断', () => {
  const longText = `Deep长消息。${'子丑寅卯辰巳午未申酉'.repeat(800)}结尾。`;
  const slice = [{ turn: 3, startSeq: 20, endSeq: 21, messages: [{ role: 'user', seq: 20, text: longText }] }];
  const parts = splitDeepSlice(slice, { deepMaxTokens: 12000 });
  assert.ok(parts.length > 1);
  const joined = parts.flatMap((turns) => turns).flatMap((turn) => turn.messages).map((message) => message.text).join('');
  assert.equal(joined, longText);
  const input = buildExtractInput({ turns: parts[0], summary: '', entries: [], memoir: [], budgetBytes: 48000, budgetTokens: 12000 });
  assert.ok(input.includes(parts[0][0].messages[0].text.slice(0, 20)));
});

test('2C4 重建单元只取真实用户，保留图片引用，工具内容脱敏', () => {
  const record = {
    id: 'session-a', root: true, sourceKind: 'root', events: [
      { type: 'session', seq: 1, data: { id: 'session-a', cwd: 'C:\\memory-workspace', createdAt: 1 } },
      { type: 'turn/start', seq: 2, data: { turn: 1 } },
      userEvent(3, 1, '普通消息', { kind: 'user' }),
      userEvent(4, 1, '注入快照', { kind: 'feiyu-memory' }),
      { type: 'user/message', seq: 5, data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'image', mimeType: 'image/png' }] } },
      { type: 'assistant/message', seq: 6, data: { turn: 1, message: { content: [{ type: 'text', text: '回复' }, { type: 'reasoning', text: '思考' }] } } },
      { type: 'tool/call', seq: 7, data: { turn: 1, name: 'run', callId: 'c1', arguments: '{"token":"sk-12345678901234567890"}' } },
      { type: 'tool/result', seq: 8, data: { turn: 1, message: { content: [{ type: 'text', text: 'email a@b.com' }] } } },
      { type: 'turn/end', seq: 9, data: { turn: 1 } },
    ],
  };
  const extracted = extractSessionUnits(record);
  const userUnits = extracted.units.filter((unit) => unit.role === 'user');
  assert.equal(userUnits.length, 1);
  assert.equal(userUnits[0].text, '普通消息');
  assert.equal(extracted.images.length, 1);
  assert.equal(extracted.images[0].processed, false);
  assert.ok(extracted.units.some((unit) => unit.role === 'image'));
  assert.ok(extracted.units.filter((unit) => unit.role === 'tool_call').every((unit) => !unit.text.includes('sk-12345678901234567890')));
  assert.ok(extracted.units.filter((unit) => unit.role === 'tool_result').every((unit) => !unit.text.includes('a@b.com')));
  assert.ok(!extracted.units.some((unit) => unit.text.includes('思考')));
});

test('2C4 分块与证据校验：有效证据保留，秘密/伪造证据丢弃', () => {
  const record = { id: 'session-b', root: true, sourceKind: 'root', events: [
    { type: 'turn/start', seq: 1, data: { turn: 1 } }, userEvent(2, 1, '我喜欢雨天整理旧书。'), { type: 'turn/end', seq: 3, data: { turn: 1 } },
  ] };
  const extracted = extractSessionUnits(record);
  const chunks = buildChunks(extracted.units, { targetTokens: 1000 });
  assert.equal(chunks.length, 1);
  const chunk = chunks[0];
  const parsed = { facts: [
    { kind: 'preference', content: '用户喜欢雨天整理旧书', summary: '雨天旧书偏好', tags: ['音乐'], importance: 2, affect: 1, confidence: 0.9, evidence: [{ sessionId: 'session-b', turn: 1, seqStart: 2, seqEnd: 2, quote: '我喜欢雨天整理旧书。' }] },
    { kind: 'preference', content: '伪造证据', summary: '伪造', evidence: [{ sessionId: 'session-b', turn: 1, seqStart: 2, seqEnd: 2, quote: '不存在的话' }] },
    { kind: 'preference', content: '密钥 sk-12345678901234567890', summary: '密钥', evidence: [{ sessionId: 'session-b', turn: 1, seqStart: 2, seqEnd: 2, quote: '我喜欢雨天整理旧书。' }] },
  ], memoirs: [] };
  const out = validateChunkOutput(parsed, chunk, { tombstoneHashes: new Set(), forgottenRecords: [] });
  assert.equal(out.facts.length, 1);
  assert.equal(out.facts[0].content, '用户喜欢雨天整理旧书');
  assert.equal(out.facts[0].evidence[0].sessionId, 'session-b');
  assert.ok(out.dropped.length >= 2);
});

test('2C4 准备计划检查非根会话独有真实用户内容并纳入对应回合', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feiyu-rebuild-plan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, '阿澈');
  await fs.mkdir(workspace, { recursive: true });
  const sessionDir = path.join(dir, 'sessions');
  async function writeSession(id, header, events) {
    const folder = path.join(sessionDir, id);
    await fs.mkdir(folder, { recursive: true });
    const lines = [JSON.stringify({ type: 'session', seq: 0, ...header }), ...events.map((event) => JSON.stringify(event))];
    await fs.writeFile(path.join(folder, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`)));
  }
  await writeSession('root-1', { id: 'root-1', cwd: workspace, createdAt: 1 }, [
    { type: 'turn/start', seq: 1, data: { turn: 1 } }, userEvent(2, 1, '根会话内容'), { type: 'turn/end', seq: 3, data: { turn: 1 } },
  ]);
  await writeSession('child-1', { id: 'child-1', cwd: workspace, createdAt: 2, parentSession: 'root-1', origin: 'subagent', delegationDepth: 1 }, [
    { type: 'turn/start', seq: 1, data: { turn: 1 } }, userEvent(2, 1, '子会话独有内容'), { type: 'turn/end', seq: 3, data: { turn: 1 } },
  ]);
  const plan = prepareRebuildPlan({ sessionsDir: sessionDir, workspace, targetTokens: 1000 });
  assert.equal(plan.rootSessions, 1);
  assert.equal(plan.nonRootChecked, 1);
  assert.equal(plan.nonRootIncluded.length, 1);
  assert.equal(plan.nonRootIncluded[0].id, 'child-1');
  assert.equal(plan.nonRootIncluded[0].uniqueMessages, 1);
  assert.equal(plan.turns, 2);
  assert.ok(plan.manifestRows.some((row) => row.sessionId === 'child-1'));
  assert.ok(plan.manifestRows.every((row) => !row.unitId.includes('feiyu-memory')));
});

test('2C4 重建端到端（fake 账号模型）：生成独立记忆目录、报告与断点续跑不重复', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'feiyu-rebuild-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, '阿澈');
  const sessionsDir = path.join(dir, 'sessions');
  const memoryDir = path.join(dir, 'prod-memory');
  const outDir = path.join(dir, 'rebuild-out');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(memoryDir, { recursive: true });
  await fs.writeFile(path.join(memoryDir, 'state.json'), JSON.stringify({ tombstones: [], longTermForgotten: [] }));
  const folder = path.join(sessionsDir, 'root-e2e');
  await fs.mkdir(folder, { recursive: true });
  const events = [
    { type: 'session', id: 'root-e2e', cwd: workspace, createdAt: 1 },
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    userEvent(2, 1, '我喜欢雨天整理旧书。我也很重视安静陪伴。'),
    { type: 'turn/end', seq: 3, time: 1003, data: { turn: 1 } },
  ];
  await fs.writeFile(path.join(folder, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`)));
  let calls = 0;
  const llm = {
    provider: 'deepseek-account', model: 'deepseek-flash',
    async call({ system }) {
      calls += 1;
      const usage = { input_tokens: 100, output_tokens: 20 };
      if (system.includes('跨会话记忆重建提取器')) {
        return { text: JSON.stringify({
          facts: [
            { kind: 'preference', content: '用户喜欢雨天整理旧书。', summary: '雨天旧书偏好', tags: ['音乐'], importance: 2, affect: 1, confidence: 0.9, evidence: [{ sessionId: 'root-e2e', turn: 1, seqStart: 2, seqEnd: 2, quote: '我喜欢雨天整理旧书。' }] },
            { kind: 'interaction_style', content: '用户重视安静陪伴。', summary: '安静陪伴的相处方式', tags: ['相处'], importance: 2, affect: 1, confidence: 0.9, evidence: [{ sessionId: 'root-e2e', turn: 1, seqStart: 2, seqEnd: 2, quote: '我也很重视安静陪伴。' }] },
          ],
          memoirs: [{ title: '雨天整理旧书', at: '2026-12-01', background: '雨天', course: '一起整理旧书', followup: '继续安静陪伴', quote: '我喜欢雨天整理旧书。', evidence: [{ sessionId: 'root-e2e', turn: 1, seqStart: 2, seqEnd: 2, quote: '我喜欢雨天整理旧书。' }] }],
        }), usage };
      }
      if (system.includes('分批整理器') || system.includes('中间整理器')) return { text: '- 用户喜欢雨天整理旧书。\n- 用户重视安静陪伴。', usage };
      if (system.includes('2C-4 重建要求')) return { text: '# 我记住的用户\n\n## 用户是谁\n\n- 用户喜欢雨天整理旧书。\n- 用户重视安静陪伴。', usage };
      if (system.includes('浮动核心')) {
        return { text: JSON.stringify({
          core: [{ title: '雨天旧书与安静陪伴', body: '喜欢雨天整理旧书，也重视安静陪伴。', sources: [], reason: '反复出现的偏好' }],
          memoirs: [{ title: '安静整理旧书', at: '2026-12-01', background: '雨天', course: '一起整理旧书', followup: '继续安静陪伴', quote: '我喜欢雨天整理旧书。', related: [] }],
        }), usage };
      }
      return { text: '{}', usage };
    },
  };
  const first = await runRebuild({ out: outDir, sessionsDir, workspace, memoryDir, llm, noIndex: true, concurrency: 1 });
  assert.equal(first.ok, true);
  assert.equal(first.status, 'completed');
  assert.ok(calls >= 4);
  assert.equal(first.usage.requests, calls);
  const activeRaw = await fs.readFile(path.join(outDir, 'memory', 'raw_memories.md'), 'utf8');
  assert.ok(activeRaw.includes('用户喜欢雨天整理旧书。'));
  const summary = await fs.readFile(path.join(outDir, 'memory', 'memory_summary.md'), 'utf8');
  assert.ok(summary.includes('我记住的用户'));
  const coreFile = await fs.readFile(path.join(outDir, 'memory', 'floating_core.md'), 'utf8');
  assert.ok(coreFile.includes('雨天旧书与安静陪伴'));
  const memoir = await fs.readFile(path.join(outDir, 'memory', 'memoir.md'), 'utf8');
  assert.ok(memoir.includes('安静整理旧书') || memoir.includes('雨天整理旧书'));
  const report = JSON.parse(await fs.readFile(path.join(outDir, 'reports', 'report-data.json'), 'utf8'));
  assert.equal(report.facts, 2);
  assert.equal(report.activeEntries, 2);
  assert.equal(report.coreItems, 1);
  const callsAfterFirst = calls;
  const second = await runRebuild({ out: outDir, sessionsDir, workspace, memoryDir, llm, noIndex: true, concurrency: 1 });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyCompleted, true);
  const rawAgain = await fs.readFile(path.join(outDir, 'memory', 'raw_memories.md'), 'utf8');
  assert.equal((rawAgain.match(/## mem-/g) ?? []).length, (activeRaw.match(/## mem-/g) ?? []).length);
  const state = JSON.parse(await fs.readFile(path.join(outDir, 'rebuild-state.json'), 'utf8'));
  assert.equal(state.resumeCount, 0);
  assert.equal(state.usage.requests, callsAfterFirst);
  assert.equal(calls, callsAfterFirst);
});

test('2C4.1 分类映射细化：关系、价值观、爱好、昵称与近期状态避免过度合并', () => {
  assert.equal(categoryForKind('relationship', { content: '妈妈一直很支持我' }), 'life.people');
  assert.equal(categoryForKind('interaction_style', { content: '用户喜欢让我叫用户小名' }), 'relation.nickname');
  assert.equal(categoryForKind('profile', { content: '我的原则是重视诚实和底线' }), 'identity.values');
  assert.equal(categoryForKind('preference', { content: '我最大的爱好是旧书和阅读' }), 'daily.hobby');
  assert.equal(categoryForKind('emotion_shift', { content: '那几天一直很焦虑担心' }), 'recent.worry');
  assert.equal(categoryForKind('interaction_style', { content: '以后我们约定保持这样的相处节奏' }), 'relation.mode');
  assert.equal(categoryForKind('boundary', { content: '不要擅自替我操作' }), 'relation.boundary');
});

test('2C4.1 回忆录重建不再硬切前100条', async () => {
  const source = await fs.readFile(new URL('../scripts/rebuild-history.mjs', import.meta.url), 'utf8');
  assert.ok(!source.includes('memoirCandidates.slice(0, 100)'));
  assert.ok(source.includes('for (const raw of memoirCandidates)'));
  assert.ok(source.includes('memoirStats.capacitySkipped'));
  assert.ok(source.includes('memoir-overflow.json'));
});

test('2C4 脱敏与提示词包含完整证据要求', () => {
  const value = sanitizeForModel('token=abcdef123456 Bearer abcdefghijklmnop a@b.com 13800138000 C:\\Users\\tester\\x');
  assert.ok(!value.includes('abcdef123456'));
  assert.ok(!value.includes('a@b.com'));
  assert.ok(!value.includes('13800138000'));
  assert.ok(!value.includes('tester'));
  assert.match(EXTRACT_SYSTEM_PROMPT, /evidence/);
  assert.match(EXTRACT_SYSTEM_PROMPT, /图片/);
});
