import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { makeTempDir } from './helpers.js';
import { extractDeepTurns } from '../lib/deepmem.js';
import { loadSessionFile, readSessionText } from '../scripts/deep-backfill.mjs';

function sessionRecords({ id, cwd, delegationDepth = 0, messages }) {
  const records = [{ type: 'session', version: 4, id, createdAt: Date.parse('2026-12-01T20:00:00+08:00'), cwd, delegationDepth }];
  let seq = 0;
  let turn = 0;
  for (const message of messages) {
    if (message.role === 'user') {
      turn += 1;
      records.push({ seq: (seq += 1), type: 'turn/start', data: { turn } });
      records.push({
        seq: (seq += 1),
        type: 'user/message',
        data: { id: `u-${seq}`, role: 'user', content: [{ type: 'text', text: message.text }], source: message.source ?? { kind: 'user' } },
      });
    } else {
      records.push({
        seq: (seq += 1),
        type: 'assistant/message',
        data: { id: `a-${seq}`, role: 'assistant', message: { content: [{ type: 'text', text: message.text }] } },
      });
      records.push({ seq: (seq += 1), type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
    }
  }
  return records;
}

/** 写成 DSH 真实格式：多条 zstd frame 顺序拼接。 */
async function writeSession(root, records) {
  const dir = path.join(root, '--X-ws--', records[0].id);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const lines = records.map((record) => `${JSON.stringify(record)}\n`);
  const half = Math.ceil(lines.length / 2);
  const frames = [
    zlib.zstdCompressSync(Buffer.from(lines.slice(0, half).join(''), 'utf8')),
    zlib.zstdCompressSync(Buffer.from(lines.slice(half).join(''), 'utf8')),
  ];
  await writeFile(file, Buffer.concat(frames));
  return file;
}

test('extractDeepTurns 只保留用户自己的发言，过滤注入上下文', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '记忆快照内容' }], source: { kind: 'feiyu-memory' } } },
    { seq: 3, type: 'user/message', data: { content: [{ type: 'text', text: '运行时上下文' }], source: { kind: 'runtime-context' } } },
    { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: '我最喜欢旧纸和浅木色' }], source: { kind: 'user' } } },
    { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '记住了。' }] } } },
    { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 7, type: 'turn/start', data: { turn: 2 } },
    { seq: 8, type: 'user/message', data: { content: [{ type: 'text', text: '不许擅自开工' }], source: { kind: 'user' } } },
    { seq: 9, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好。' }] } } },
    { seq: 10, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ];
  const turns = extractDeepTurns(events);
  assert.equal(turns.length, 2);
  const texts = turns.flatMap((turn) => turn.messages.filter((message) => message.role === 'user').map((message) => message.text));
  assert.deepEqual(texts, ['我最喜欢旧纸和浅木色', '不许擅自开工']);
});

test('loadSessionFile 读多帧会话并按工作区过滤', async (t) => {
  const root = await makeTempDir(t);
  const inside = await writeSession(root, sessionRecords({
    id: 'session-inside',
    cwd: 'C:\\memory-workspace',
    messages: [
      { role: 'user', text: '用户喜欢浅木色、黄铜小件和旧纸气味' },
      { role: 'assistant', text: '记住了。' },
      { role: 'user', text: '以后每个周六晚上一起整理记忆库' },
      { role: 'assistant', text: '好。' },
    ],
  }));
  await writeSession(root, sessionRecords({
    id: 'session-outside',
    cwd: 'C:\\other-workspace',
    messages: [{ role: 'user', text: '别的工作区内容' }, { role: 'assistant', text: '嗯。' }],
  }));
  await writeSession(root, sessionRecords({
    id: 'session-subagent',
    cwd: 'C:\\memory-workspace',
    delegationDepth: 1,
    messages: [{ role: 'user', text: '子代理内容' }, { role: 'assistant', text: '嗯。' }],
  }));

  const text = await readSessionText(inside);
  assert.match(text, /session-inside/);

  const loaded = await loadSessionFile(inside, { workspace: 'C:\\memory-workspace' });
  assert.equal(loaded.header.id, 'session-inside');
  assert.equal(loaded.turns.length, 2);
  assert.match(loaded.turns[0].messages[0].text, /旧纸/);

  const outside = await loadSessionFile(path.join(root, '--X-ws--', 'session-outside', 'session.v4.jsonl.zstd'), { workspace: 'C:\\memory-workspace' });
  assert.equal(outside, null);
  const subagent = await loadSessionFile(path.join(root, '--X-ws--', 'session-subagent', 'session.v4.jsonl.zstd'), { workspace: 'C:\\memory-workspace' });
  assert.equal(subagent, null);
});

test('回溯状态文件记录游标，重复运行不重复写入', async (t) => {
  const root = await makeTempDir(t);
  const file = await writeSession(root, sessionRecords({
    id: 'session-once',
    cwd: 'C:\\memory-workspace',
    messages: [
      { role: 'user', text: '我决定搬去海边小镇，跟师傅学旧书装订' },
      { role: 'assistant', text: '记下了。' },
    ],
  }));
  const loaded = await loadSessionFile(file, { workspace: 'C:\\memory-workspace' });
  const { MemoryStore } = await import('../lib/store.js');
  const { MemoirStore } = await import('../lib/memoir.js');
  const { DeepMemoryService } = await import('../lib/deepmem.js');
  const memoryDir = path.join(root, 'memories');
  const store = new MemoryStore({ memoryDir });
  await store.init();
  const memoir = new MemoirStore({ memoryDir });
  await memoir.init();
  const deep = new DeepMemoryService({ store, memoir, config: {}, privateWorkspace: 'C:\\memory-workspace' });
  await deep.init();
  const first = await deep.ingestSession({ sessionId: loaded.header.id, turns: loaded.turns, engine: 'rule' });
  assert.equal(first.added, 1);
  const second = await deep.ingestSession({ sessionId: loaded.header.id, turns: loaded.turns, engine: 'rule' });
  assert.equal(second.added, 0);
  const state = JSON.parse(await readFile(path.join(memoryDir, 'deepmem.json'), 'utf8'));
  assert.equal(state.cursors[loaded.header.id].lastTurn, loaded.turns.at(-1).turn);
  assert.ok(Object.keys(state.processed).length >= 1);
  const entry = (await store.listActive())[0];
  assert.equal(entry.category, 'life.turning');
  assert.ok(entry.quote.includes('搬去'));
});
