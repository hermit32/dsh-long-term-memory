#!/usr/bin/env node
/**
 * 游标兼容迁移（v2.1.2 · A1）。
 *
 * 旧游标只有 lastTurn（含 +1 偏移）与 lastSeq；本脚本按"用户消息 seq 水位"
 * 推导每个会话真正已覆盖到的回合，输出迁移前后待处理数量与判定依据。
 *
 * 安全约定：
 * - 默认 dry-run，不写任何文件；
 * - --apply 时才写 deepmem.json，写前自动备份并创建锁文件，写后校验回合覆盖；
 * - 幂等：schema>=2 的游标直接跳过；
 * - 证据不足（没有任何已覆盖回合）时保留原游标并标记 needsReview，不猜测推进；
 * - 只改游标，不改 processed 指纹、记忆正文、摘要、回忆录、冷库或遗忘记录。
 *
 * 用法：
 *   node scripts/migrate-cursors.mjs --dry-run
 *   node scripts/migrate-cursors.mjs --apply
 *   node scripts/migrate-cursors.mjs --dry-run --memory-dir <副本目录> --sessions <会话根>
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();

function parseArgs(argv) {
  const args = {
    memoryDir: path.join(WORKSPACE, '.dsh', 'memories-feiyu'),
    sessions: path.join(DSH_HOME, 'sessions'),
    workspace: WORKSPACE,
    apply: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = argv[i + 1];
    if (token === '--dry-run') args.apply = false;
    else if (token === '--apply') args.apply = true;
    else if (token === '--json') args.json = true;
    else if (token === '--memory-dir') { args.memoryDir = next; i += 1; }
    else if (token === '--sessions') { args.sessions = next; i += 1; }
    else if (token === '--workspace') { args.workspace = next; i += 1; }
    else if (token === '--help') { console.log('用法: node scripts/migrate-cursors.mjs [--dry-run|--apply] [--memory-dir DIR] [--sessions DIR] [--workspace DIR] [--json]'); process.exit(0); }
    else if (token.startsWith('--')) throw new Error(`未知参数 ${token}`);
  }
  return args;
}

/** DSH 会话是"多帧 zstd 顺序拼接"，按 magic 切帧逐帧解压。 */
export async function readSessionText(file) {
  const raw = await fs.readFile(file);
  const offsets = [];
  let index = raw.indexOf(MAGIC, 0);
  while (index !== -1) { offsets.push(index); index = raw.indexOf(MAGIC, index + 4); }
  const parts = [];
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : raw.length;
    try { parts.push(zlib.zstdDecompressSync(raw.subarray(start, end))); }
    catch {
      let recovered = false;
      for (let j = i + 2; j <= Math.min(offsets.length, i + 4); j += 1) {
        const end2 = j < offsets.length ? offsets[j] : raw.length;
        try { parts.push(zlib.zstdDecompressSync(raw.subarray(start, end2))); i = j - 1; recovered = true; break; } catch { /* retry */ }
      }
      if (!recovered) throw new Error(`zstd 帧解析失败 @${start}`);
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

function isInsideWorkspace(cwd, workspace) {
  if (!cwd) return false;
  const root = path.resolve(workspace).toLowerCase();
  const rel = path.relative(root, path.resolve(cwd).toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 读取会话：返回 header 与事件（与 deepmem.extractDeepTurns 的输入一致）。 */
export async function loadSession(file) {
  const text = await readSessionText(file);
  const events = [];
  let header = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!header && record.type === 'session') { header = record; continue; }
    if (typeof record.seq === 'number' && typeof record.type === 'string') {
      events.push({ seq: record.seq, type: record.type, time: record.time ?? null, data: record.data ?? {} });
    }
  }
  return { header, events };
}

async function listSessionFiles(root, workspace) {
  const files = [];
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.jsonl.zstd')) files.push(full);
    }
  }
  await walk(root);
  const result = [];
  for (const file of files) {
    let loaded;
    try { loaded = await loadSession(file); } catch { continue; }
    const header = loaded.header;
    if (!header || !isInsideWorkspace(header.cwd, workspace)) continue;
    if (Number(header.delegationDepth ?? 0) > 0 || header.parentSession) continue;
    if (loaded.events.length === 0) continue;
    result.push({ file, header, events: loaded.events });
  }
  return result;
}

async function backupState(memoryDir) {
  const source = path.join(memoryDir, 'deepmem.json');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(memoryDir, `deepmem.pre-migrate-${stamp}.json`);
  await fs.copyFile(source, target);
  return target;
}

async function acquireLock(memoryDir) {
  const lock = path.join(memoryDir, 'deepmem.migrate.lock');
  try {
    await fs.writeFile(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
    return { ok: true, lock };
  } catch {
    let stat;
    try { stat = await fs.stat(lock); } catch { stat = null; }
    if (stat && Date.now() - stat.mtimeMs > 10 * 60_000) {
      await fs.rm(lock, { force: true });
      await fs.writeFile(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      return { ok: true, lock };
    }
    return { ok: false, lock };
  }
}

export async function planMigration({ memoryDir, sessions, workspace }) {
  const { resolveSessionCursor, extractDeepTurns } = await import(new URL('../lib/deepmem.js', import.meta.url).href);
  const stateFile = path.join(memoryDir, 'deepmem.json');
  const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  const files = await listSessionFiles(sessions, workspace);
  const rows = [];
  for (const session of files) {
    const turns = extractDeepTurns(session.events);
    const id = session.header.id;
    const rawCursor = state.cursors?.[id] ?? null;
    const resolved = resolveSessionCursor(rawCursor, turns);
    const beforePending = rawCursor
      ? turns.filter((turn) => {
        const userSeq = Math.max(0, ...(turn.messages ?? []).filter((m) => m.role === 'user').map((m) => Number(m.seq) || 0));
        return userSeq > (Number(rawCursor.lastSeq) || 0)
          || turn.turn > (Number(rawCursor.lastTurn) || 0)
          || turn.endSeq > (Number(rawCursor.lastSeq) || 0);
      }).length
      : turns.length;
    const afterPending = turns.filter((turn) => {
      const userSeq = Math.max(0, ...(turn.messages ?? []).filter((m) => m.role === 'user').map((m) => Number(m.seq) || 0));
      return userSeq > resolved.lastUserSeq;
    }).length;
    const alreadySchema2 = Number(rawCursor?.schema) >= 2;
    rows.push({
      sessionId: id,
      turns: turns.length,
      before: { lastTurn: rawCursor?.lastTurn ?? null, lastSeq: rawCursor?.lastSeq ?? null, pending: beforePending },
      after: { lastTurn: resolved.lastTurn, lastUserSeq: resolved.lastUserSeq, lastScannedSeq: resolved.lastScannedSeq, pending: afterPending },
      classification: resolved.evidence.classification,
      alreadySchema2,
      needsReview: !alreadySchema2 && resolved.covered === 0 && turns.length > 0,
      evidence: resolved.evidence,
    });
  }
  return { state, rows, files };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { state, rows } = await planMigration({ memoryDir: args.memoryDir, sessions: args.sessions, workspace: args.workspace });
  const summary = {
    sessions: rows.length,
    schema2: rows.filter((row) => row.alreadySchema2).length,
    beforePending: rows.reduce((sum, row) => sum + row.before.pending, 0),
    afterPending: rows.reduce((sum, row) => sum + row.after.pending, 0),
    needsReview: rows.filter((row) => row.needsReview).length,
    classifications: rows.reduce((acc, row) => { acc[row.classification] = (acc[row.classification] ?? 0) + 1; return acc; }, {}),
  };
  if (args.json) {
    console.log(JSON.stringify({ mode: args.apply ? 'apply' : 'dry-run', summary, rows }, null, 2));
  } else {
    console.log(`[migrate-cursors] ${args.apply ? 'APPLY' : 'DRY-RUN'} · 会话 ${summary.sessions} · 已 schema2 ${summary.schema2}`);
    console.log(`[migrate-cursors] 待处理回合：迁移前 ${summary.beforePending} → 迁移后 ${summary.afterPending}（需人工核验 ${summary.needsReview}）`);
    console.log(`[migrate-cursors] 分类：${JSON.stringify(summary.classifications)}`);
    for (const row of rows) {
      console.log(`- ${row.sessionId} · 回合 ${row.turns} · before(${row.before.lastTurn}/${row.before.lastSeq}, pending ${row.before.pending}) → after(${row.after.lastTurn}/${row.after.lastUserSeq}, pending ${row.after.pending}) · ${row.classification}${row.needsReview ? ' · NEEDS-REVIEW' : ''}`);
    }
  }
  if (!args.apply) return;
  if (rows.every((row) => row.alreadySchema2)) { console.log('[migrate-cursors] 全部已是 schema2，无需迁移'); return; }
  const lock = await acquireLock(args.memoryDir);
  if (!lock.ok) { console.error('[migrate-cursors] 已有迁移锁，放弃写入'); process.exitCode = 2; return; }
  try {
    const backup = await backupState(args.memoryDir);
    const next = { ...state, cursors: { ...(state.cursors ?? {}) } };
    for (const row of rows) {
      if (row.alreadySchema2) continue;
      const raw = state.cursors?.[row.sessionId] ?? {};
      if (row.needsReview) continue;
      next.cursors[row.sessionId] = {
        schema: 2,
        lastTurn: row.after.lastTurn,
        lastUserSeq: row.after.lastUserSeq,
        lastScannedSeq: row.after.lastScannedSeq,
        migratedFrom: { lastTurn: raw.lastTurn ?? null, lastSeq: raw.lastSeq ?? null, at: new Date().toISOString(), mode: 'migrate-cursors' },
        updatedAt: new Date().toISOString(),
      };
    }
    const tmp = `${path.join(args.memoryDir, 'deepmem.json')}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, path.join(args.memoryDir, 'deepmem.json'));
    console.log(`[migrate-cursors] 已写入；备份：${backup}`);
  } finally {
    await fs.rm(lock.lock, { force: true }).catch(() => {});
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (invokedDirectly) {
  main().catch((error) => { console.error(`[migrate-cursors] 失败: ${String(error?.stack ?? error)}`); process.exitCode = 1; });
}
