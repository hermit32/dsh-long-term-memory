#!/usr/bin/env node
/** 2C4.1：对 v2 候选记忆做元数据级时间修复（不改正文/摘要/容量），新建独立副本。 */
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore, RAW_HEADER, ARCHIVE_HEADER } from '../lib/store.js';
import { buildVectorIndex } from './rebuild-history.mjs';

const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const V1 = process.argv[2] || path.join(WORKSPACE, '.dsh', 'memories-feiyu');
const V2_MEMORY = process.argv[3] || V1;
const OUT = process.argv[4] || path.join(WORKSPACE, '.dsh', 'memories-feiyu-repaired');
const OUT_ROOT = path.dirname(OUT);
if (path.resolve(OUT) === path.resolve(V2_MEMORY)) throw new Error('目标必须独立于 v2 原件');

function blocksOf(text) {
  const lines = String(text ?? '').split(/\r?\n/); const blocks = []; let current = null;
  for (const line of lines) {
    if (line.startsWith('## mem-')) { if (current) blocks.push(current.join('\n').trim()); current = [line]; }
    else if (current) current.push(line);
  }
  if (current) blocks.push(current.join('\n').trim());
  return blocks.filter(Boolean);
}
const manifestRows = fs.readFileSync(path.join(V1, 'manifest.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const timeMap = new Map();
for (const row of manifestRows) timeMap.set(`${row.sessionId}:${row.turn}:${row.seq}`, Number(row.time) || 0);
const isoOffset = (ms) => `${new Date(ms + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`;

function timeOfEvidence(evidence) {
  let latest = 0;
  for (const ev of Array.isArray(evidence) ? evidence : []) {
    for (let seq = Number(ev.seqStart); seq <= Number(ev.seqEnd); seq += 1) {
      latest = Math.max(latest, timeMap.get(`${ev.sessionId}:${ev.turn}:${seq}`) || 0);
    }
  }
  return latest;
}

const sourceStore = new MemoryStore({ memoryDir: V2_MEMORY, now: () => new Date() });
await sourceStore.init();
const sourceEntries = [...await sourceStore.listActive(), ...await sourceStore.listArchived()];
const entryTime = new Map(sourceEntries.map((entry) => [entry.id, timeOfEvidence(entry.evidence)]));
function stampBlock(block, ms) {
  if (!ms) return block;
  const stamp = isoOffset(ms);
  let out = block;
  out = out.replace(/^- 创建[：:]\s*.*$/m, `- 创建: ${stamp}`);
  if (/^- 观察于[：:]/m.test(out)) out = out.replace(/^- 观察于[：:]\s*.*$/m, `- 观察于: ${stamp}`);
  else out = out.replace(/^- 创建[：:].*$/m, (line) => `${line}\n- 观察于: ${stamp}`);
  return out;
}

const activeRaw = fs.readFileSync(path.join(V2_MEMORY, 'raw_memories.md'), 'utf8');
const archiveRaw = fs.readFileSync(path.join(V2_MEMORY, 'archive', 'raw_memories.md'), 'utf8');
const allBlocks = [...blocksOf(activeRaw), ...blocksOf(archiveRaw)].map((block, index) => {
  const id = (block.match(/^## (mem-[0-9a-f]{8})/m) || [])[1] ?? '';
  const ms = entryTime.get(id) ?? 0;
  return { block: stampBlock(block, ms), ms, index, id };
});
allBlocks.sort((a, b) => (a.ms - b.ms) || (a.index - b.index));

await fs.promises.rm(OUT_ROOT, { recursive: true, force: true }).catch(() => {});
await fs.promises.mkdir(path.join(OUT, 'archive'), { recursive: true });
for (const name of ['state.json', 'memory_summary.md', 'floating_core.md', 'memoir.md']) {
  const src = path.join(V2_MEMORY, name);
  if (fs.existsSync(src)) await fs.promises.copyFile(src, path.join(OUT, name));
}
for (const folder of ['summary_history', 'memoir_history']) {
  const src = path.join(V2_MEMORY, folder);
  if (fs.existsSync(src)) await fs.promises.cp(src, path.join(OUT, folder), { recursive: true });
}
await fs.promises.writeFile(path.join(OUT, 'raw_memories.md'), `${RAW_HEADER}\n\n${allBlocks.map((row) => row.block).join('\n\n')}\n`);
await fs.promises.writeFile(path.join(OUT, 'archive', 'raw_memories.md'), `${ARCHIVE_HEADER}\n`);

const store = new MemoryStore({ memoryDir: OUT, maxActiveMemories: 500, rawArchiveMaxBytes: 900000, maxContentBytes: 36000, now: () => new Date() });
await store.init();
if (typeof store._enforceLimits === 'function') await store._enforceLimits();
const active = await store.listActive();
const archived = await store.listArchived();
const evidenceDates = (entries) => entries.map((entry) => {
  const block = allBlocks.find((row) => row.id === entry.id);
  return block?.ms ?? 0;
}).filter(Boolean).sort((a, b) => a - b);
const activeTimes = evidenceDates(active);
const archiveTimes = evidenceDates(archived);
const median = (list) => list.length ? list[Math.floor(list.length / 2)] : 0;
const asDate = (ms) => ms ? new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) : '';
const vector = await buildVectorIndex(OUT);
const report = {
  generatedAt: new Date().toISOString(), source: V2_MEMORY, out: OUT,
  bodyPreserved: true, active: active.length, archived: archived.length,
  activeMinDate: asDate(activeTimes[0]), activeMaxDate: asDate(activeTimes.at(-1)), activeMedianDate: asDate(median(activeTimes)),
  archiveMedianDate: asDate(median(archiveTimes)),
  activeCreatedDistinct: new Set(active.map((entry) => String(entry.createdAt).slice(0, 10))).size,
  vector,
};
await fs.promises.mkdir(path.join(OUT_ROOT, 'artifacts'), { recursive: true });
await fs.promises.writeFile(path.join(OUT_ROOT, 'artifacts', 'time-repair-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(0);
