import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { resolveSessionCursor, extractDeepTurns } from '../lib/deepmem.js';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService } from '../lib/deepmem.js';

function eventsFor(turns, options = {}) {
  const events = [];
  let seq = 0;
  for (const turn of turns) {
    events.push({ seq: (seq += 1), type: 'turn/start', data: { turn: turn.turn } });
    events.push({ seq: (seq += 1), type: 'user/message', data: { turn: turn.turn, content: [{ type: 'text', text: turn.text }], source: { kind: 'user' } } });
    events.push({ seq: (seq += 1), type: 'assistant/message', data: { turn: turn.turn, message: { content: [{ type: 'text', text: '收到' }] } } });
    if (options.trailingEvents === false ? true : true) {
      events.push({ seq: (seq += 1), type: 'turn/end', data: { turn: turn.turn } });
    }
  }
  return { events, lastSeq: seq };
}

test('旧游标：用户消息都在 lastSeq 内 → 完全覆盖，不产生待处理回合', () => {
  const { events, lastSeq } = eventsFor([{ turn: 1, text: '第一句' }, { turn: 2, text: '第二句' }]);
  const turns = extractDeepTurns(events);
  const resolved = resolveSessionCursor({ lastTurn: 3, lastSeq }, turns);
  assert.equal(resolved.pending, 0);
  assert.equal(resolved.evidence.classification, 'fully-covered');
  assert.equal(resolved.lastTurn, 2);
  assert.equal(resolved.schema, 1);
});

test('旧游标：尾部只有工具/系统事件（endSeq 更大）不算新对话', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '第一句' }], source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '好' }] } } },
    { seq: 4, type: 'tool/call', data: { name: 'memory_search' } },
    { seq: 5, type: 'turn/end', data: { turn: 1 } },
  ];
  const turns = extractDeepTurns(events);
  const resolved = resolveSessionCursor({ lastTurn: 2, lastSeq: 3 }, turns);
  assert.equal(resolved.pending, 0);
  assert.equal(resolved.evidence.classification, 'fully-covered');
});

test('旧游标：lastSeq 之后有新的用户消息 → 识别为真实新增', () => {
  const { events } = eventsFor([{ turn: 1, text: '第一句' }, { turn: 2, text: '新的一句' }]);
  const turns = extractDeepTurns(events);
  // 只覆盖到 turn 1 的用户消息（seq=2）
  const resolved = resolveSessionCursor({ lastTurn: 2, lastSeq: 2 }, turns);
  assert.equal(resolved.pending, 1);
  assert.equal(resolved.evidence.classification, 'has-new-turns');
  assert.deepEqual(resolved.evidence.pendingTurns, [2]);
});

test('旧游标完全没有覆盖任何回合时保留待核验状态', () => {
  const { events } = eventsFor([{ turn: 1, text: '第一句' }]);
  const turns = extractDeepTurns(events);
  const resolved = resolveSessionCursor({ lastTurn: 1, lastSeq: 0 }, turns);
  assert.equal(resolved.covered, 0);
  assert.equal(resolved.pending, 1);
  assert.equal(resolved.evidence.classification, 'no-covered-turn');
});

test('schema2 游标直接按 lastUserSeq 水位判断', () => {
  const { events } = eventsFor([{ turn: 1, text: 'a' }, { turn: 2, text: 'b' }]);
  const turns = extractDeepTurns(events);
  const resolved = resolveSessionCursor({ schema: 2, lastTurn: 1, lastUserSeq: 2, lastScannedSeq: 3 }, turns);
  assert.equal(resolved.schema, 2);
  assert.equal(resolved.pending, 1);
  assert.equal(resolved.derived, false);
});

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'migrate-test-'));
  const store = new MemoryStore({ memoryDir: dir });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: dir });
  await memoir.init();
  const deep = new DeepMemoryService({ store, memoir, config: {}, curator: null });
  await deep.init();
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  return { dir, store, memoir, deep };
}

test('旧游标 ingest 不重复消费已覆盖回合，新用户消息会被处理并升级 schema2', async (t) => {
  const { store, deep, dir } = await setup(t);
  const turns = extractDeepTurns(eventsFor([{ turn: 1, text: '我最喜欢浅木色和黄铜小件' }]).events);
  deep.state.cursors['s1'] = { lastTurn: 2, lastSeq: 2 };
  await deep._writeState({ cursors: deep.state.cursors });
  const first = await deep.ingestSession({ sessionId: 's1', turns, engine: 'rule' });
  assert.equal(first.turns, 0, '已覆盖回合不应重复处理');
  const extended = extractDeepTurns(eventsFor([{ turn: 1, text: '我最喜欢浅木色和黄铜小件' }, { turn: 2, text: '以后周六一起整理记忆库' }]).events);
  const second = await deep.ingestSession({ sessionId: 's1', turns: extended, engine: 'rule' });
  assert.ok(second.turns >= 1, '新增用户消息必须被处理');
  const cursor = deep.state.cursors['s1'];
  assert.equal(cursor.schema, 2);
  assert.ok(cursor.lastUserSeq > 2);
  void store; void dir;
});

test('迁移脚本 dry-run/apply：幂等、备份、锁清理、输出前后待处理数量', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'migrate-script-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const memoryDir = path.join(root, 'memories');
  await mkdir(memoryDir, { recursive: true });
  const sessions = [
    { id: 'session-a', cwd: 'C:\\memory-workspace', turns: [{ turn: 1, text: 'a' }, { turn: 2, text: 'b' }] },
    { id: 'session-b', cwd: 'C:\\memory-workspace', turns: [{ turn: 1, text: 'c' }] },
  ];
  const header = (id, cwd) => ({ type: 'session', version: 4, id, cwd, createdAt: Date.now(), delegationDepth: 0 });
  for (const item of sessions) {
    const dir = path.join(root, 'sessions', '--X-ws--', item.id);
    await mkdir(dir, { recursive: true });
    const lines = [JSON.stringify(header(item.id, item.cwd))];
    let seq = 0;
    for (const turn of item.turns) {
      lines.push(JSON.stringify({ seq: (seq += 1), type: 'turn/start', data: { turn: turn.turn } }));
      lines.push(JSON.stringify({ seq: (seq += 1), type: 'user/message', data: { turn: turn.turn, content: [{ type: 'text', text: turn.text }], source: { kind: 'user' } } }));
      lines.push(JSON.stringify({ seq: (seq += 1), type: 'assistant/message', data: { turn: turn.turn, message: { content: [{ type: 'text', text: 'ok' }] } } }));
      lines.push(JSON.stringify({ seq: (seq += 1), type: 'turn/end', data: { turn: turn.turn } }));
    }
    await writeFile(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));
  }
  await writeFile(path.join(memoryDir, 'deepmem.json'), JSON.stringify({
    version: 2,
    cursors: {
      'session-a': { lastTurn: 3, lastSeq: 8 }, // 旧游标：session-a 两回合共 8 个事件，已全部覆盖
      'session-b': { lastTurn: 1, lastSeq: 0 }, // 未覆盖，需要待核验
    },
    processed: {},
    tasks: {},
    totals: {},
  }, null, 2));
  const { planMigration } = await import('../scripts/migrate-cursors.mjs');
  const plan = await planMigration({ memoryDir, sessions: path.join(root, 'sessions'), workspace: 'C:\\memory-workspace' });
  assert.equal(plan.rows.length, 2);
  const a = plan.rows.find((row) => row.sessionId === 'session-a');
  const b = plan.rows.find((row) => row.sessionId === 'session-b');
  assert.equal(a.after.pending, 0);
  assert.equal(a.classification, 'fully-covered');
  assert.equal(b.needsReview, true);
  // 通过命令行走 apply
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const script = path.resolve(import.meta.dirname, '..', 'scripts', 'migrate-cursors.mjs');
  await run(process.execPath, [script, '--apply', '--memory-dir', memoryDir, '--sessions', path.join(root, 'sessions'), '--workspace', 'C:\\memory-workspace']);
  const state = JSON.parse(await readFile(path.join(memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.cursors['session-a'].schema, 2);
  assert.ok(state.cursors['session-a'].migratedFrom);
  assert.equal(state.cursors['session-b'].schema, undefined, '待核验会话不应被写入');
  const files = await readdir(memoryDir);
  assert.ok(files.some((name) => name.startsWith('deepmem.pre-migrate-')), 'apply 前必须备份');
  assert.ok(!files.includes('deepmem.migrate.lock'), '锁必须释放');
  // 二次执行幂等
  await run(process.execPath, [script, '--apply', '--memory-dir', memoryDir, '--sessions', path.join(root, 'sessions'), '--workspace', 'C:\\memory-workspace']);
  const again = JSON.parse(await readFile(path.join(memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(again.cursors['session-a'].lastUserSeq, state.cursors['session-a'].lastUserSeq);
});
