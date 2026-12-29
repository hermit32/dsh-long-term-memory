#!/usr/bin/env node
/**
 * 历史对话回溯（v2.1）。
 *
 * 用新的深度记忆机制重新处理 `--sessions` 下、属于 `--workspace` 的**根会话**历史：
 * 规则提取（不依赖模型，可离线跑）→ 分类归档 → 情感显著性打分 → 共同回忆录候选，
 * 全部通过 DeepMemoryService 幂等写入，并维护断点与重试。
 *
 * 设计要点：
 * - 分批：每批 `--batch` 个会话，进度写入 `deep_backfill.json`，中断后 `--resume` 继续；
 * - 幂等：DeepMemoryService 用 (sessionId, turn 区间) 指纹跳过已处理切片，store.add 用正文指纹去重；
 * - 重试：单个会话失败按指数退避重试 `--retry` 次，仍失败则记录并继续下一个；
 * - 隔离：只读取 cwd 位于 privateWorkspace 内的根会话（delegationDepth=0），
 *   其他工作区的会话与子代理会话一律跳过；
 * - 只读原始会话，只写记忆目录（raw_memories.md / memoir.md / deepmem.json / deep_backfill.json）。
 *
 * 用法：
 *   node scripts/deep-backfill.mjs --dry-run
 *   node scripts/deep-backfill.mjs --batch 8
 *   node scripts/deep-backfill.mjs --resume --limit 20
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../lib/store.js';
import { MemoirStore } from '../lib/memoir.js';
import { DeepMemoryService, extractDeepTurns } from '../lib/deepmem.js';
import { coverageOf } from '../lib/taxonomy.js';
import { byteLength } from '../lib/text.js';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();

function parseArgs(argv) {
  const args = {
    sessions: path.join(DSH_HOME, 'sessions'),
    workspace: WORKSPACE,
    memoryDir: path.join(WORKSPACE, '.dsh', 'memories-feiyu'),
    batch: 8,
    limit: 0,
    retry: 3,
    resume: true,
    dryRun: false,
    engine: 'rule',
    turnsPerCall: 12,
    concurrency: 1,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const next = argv[index + 1];
    switch (token) {
      case '--sessions': args.sessions = next; index += 1; break;
      case '--workspace': args.workspace = next; index += 1; break;
      case '--memory-dir': args.memoryDir = next; index += 1; break;
      case '--batch': args.batch = Number(next); index += 1; break;
      case '--limit': args.limit = Number(next); index += 1; break;
      case '--retry': args.retry = Number(next); index += 1; break;
      case '--turns-per-call': args.turnsPerCall = Number(next); index += 1; break;
      case '--engine': args.engine = next; index += 1; break;
      case '--dry-run': args.dryRun = true; break;
      case '--no-resume': args.resume = false; break;
      case '--help':
        console.log('用法: node scripts/deep-backfill.mjs [--batch 8] [--limit 0] [--retry 3] [--turns-per-call 12] [--dry-run] [--no-resume]');
        process.exit(0);
        break;
      default:
        if (token.startsWith('--')) throw new Error(`未知参数 ${token}`);
        break;
    }
  }
  return args;
}

/** DSH 会话文件是「多条 zstd frame 顺序拼接」；按 magic 切帧逐帧解压。 */
export async function readSessionText(file) {
  const raw = await fs.readFile(file);
  const offsets = [];
  let index = raw.indexOf(ZSTD_MAGIC, 0);
  while (index !== -1) {
    offsets.push(index);
    index = raw.indexOf(ZSTD_MAGIC, index + 4);
  }
  const parts = [];
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : raw.length;
    try {
      parts.push(zlib.zstdDecompressSync(raw.subarray(start, end)));
    } catch {
      let recovered = false;
      for (let j = i + 2; j <= Math.min(offsets.length, i + 4); j += 1) {
        const end2 = j < offsets.length ? offsets[j] : raw.length;
        try {
          parts.push(zlib.zstdDecompressSync(raw.subarray(start, end2)));
          i = j - 1;
          recovered = true;
          break;
        } catch { /* 继续尝试更长的帧 */ }
      }
      if (!recovered) throw new Error(`zstd 帧解析失败 @${start}`);
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

function comparable(value) {
  const resolved = path.resolve(String(value ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideWorkspace(cwd, workspace) {
  if (!cwd) return false;
  const relative = path.relative(comparable(workspace), comparable(cwd));
  if (relative === '') return true;
  if (relative.startsWith('..')) return false;
  return !path.isAbsolute(relative);
}

/** 解析一个会话文件：返回 header、事件数组与完整回合。 */
export async function loadSessionFile(file, options = {}) {
  const text = await readSessionText(file);
  const events = [];
  let header = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!header && record.type === 'session') {
      header = {
        id: record.id,
        cwd: record.cwd,
        createdAt: record.createdAt,
        delegationDepth: record.delegationDepth ?? 0,
        parentSession: record.parentSession ?? '',
        origin: record.origin ?? '',
      };
      continue;
    }
    if (typeof record.seq !== 'number' || typeof record.type !== 'string') continue;
    events.push({ seq: record.seq, type: record.type, time: record.time ?? null, data: record.data ?? {} });
  }
  if (!header) return null;
  if (isInsideWorkspace(header.cwd, options.workspace) === false) return null;
  if (Number(header.delegationDepth ?? 0) > 0) return null;
  if (header.origin === 'subagent' || header.parentSession) return null;
  const turns = extractDeepTurns(events);
  return { header, events, turns, bytes: byteLength(text) };
}

async function walkSessions(root) {
  const files = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.jsonl.zstd')) files.push(full);
    }
  }
  await walk(root);
  return files.sort();
}

async function readCheckpoint(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return { version: 1, startedAt: new Date().toISOString(), sessions: {}, totals: { sessions: 0, turns: 0, added: 0, updated: 0, memoir: 0, failed: 0 } };
  }
}

async function writeCheckpoint(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const checkpointFile = path.join(args.memoryDir, 'deep_backfill.json');
  const files = await walkSessions(args.sessions);
  const checkpoint = await readCheckpoint(checkpointFile);

  console.log(`[deep-backfill] 会话文件 ${files.length} 个；工作区 ${args.workspace}`);
  const sessions = [];
  let skippedOtherWorkspace = 0;
  for (const file of files) {
    let loaded;
    try {
      loaded = await loadSessionFile(file, { workspace: args.workspace });
    } catch (error) {
      console.log(`[warn] 读取失败 ${path.basename(file)}: ${String(error?.message ?? error)}`);
      continue;
    }
    if (!loaded) { skippedOtherWorkspace += 1; continue; }
    if (loaded.turns.length === 0) continue;
    sessions.push({ file, ...loaded });
  }
  sessions.sort((a, b) => Number(a.header.createdAt ?? 0) - Number(b.header.createdAt ?? 0));
  const totalTurns = sessions.reduce((sum, session) => sum + session.turns.length, 0);
  console.log(`[deep-backfill] 命中根会话 ${sessions.length} 个，完整回合 ${totalTurns} 个；跳过非本工作区/子代理 ${skippedOtherWorkspace} 个`);

  if (args.dryRun) {
    for (const session of sessions.slice(0, 20)) {
      const done = checkpoint.sessions?.[session.header.id];
      console.log(`- ${session.header.id} · ${new Date(Number(session.header.createdAt)).toISOString().slice(0, 10)} · 回合 ${session.turns.length} · ${done ? `已处理(${done.status})` : '未处理'}`);
    }
    console.log('[deep-backfill] dry-run：未写入任何记忆。');
    return;
  }

  let seq = 0;
  const store = new MemoryStore({
    memoryDir: args.memoryDir,
    maxActiveMemories: 100000,
    rawArchiveMaxBytes: 100000000,
    idFactory: () => {
      seq += 1;
      return `mem-${randomBytes(3).toString('hex')}${(seq % 256).toString(16).padStart(2, '0')}`;
    },
  });
  await store.init();
  const memoir = new MemoirStore({ memoryDir: args.memoryDir, maxItems: 2000 });
  await memoir.init();
  const deep = new DeepMemoryService({
    store,
    memoir,
    curator: null,
    config: {
      deepEnabled: true,
      deepIncrementalEnabled: true,
      deepTurnsPerCall: Math.max(1, args.turnsPerCall),
      deepMaxOpsPerCall: 24,
      deepMemoirMinSignals: 2,
      deepTransientTtlHours: 720,
    },
    privateWorkspace: args.workspace,
  });
  await deep.init();

  const limit = Number.isFinite(args.limit) && args.limit > 0 ? args.limit : sessions.length;
  const batch = Math.max(1, args.batch);
  let processed = 0;
  let added = 0;
  let updated = 0;
  let memoirs = 0;
  const failures = [];

  for (let index = 0; index < Math.min(limit, sessions.length); index += batch) {
    const slice = sessions.slice(index, index + batch);
    for (const session of slice) {
      const id = session.header.id;
      const existing = checkpoint.sessions?.[id];
      if (args.resume && existing?.status === 'done') { processed += 1; continue; }
      let attempt = 0;
      let result = null;
      let error = '';
      while (attempt < Math.max(1, args.retry)) {
        attempt += 1;
        try {
          result = await deep.ingestSession({
            sessionId: id,
            turns: session.turns,
            engine: 'rule',
            maxSlices: Math.max(1, Math.ceil(session.turns.length / Math.max(1, args.turnsPerCall)) + 2),
          });
          error = '';
          break;
        } catch (caught) {
          error = String(caught?.message ?? caught);
          if (attempt < args.retry) await sleep(500 * 2 ** (attempt - 1));
        }
      }
      const status = result ? (result.errors.length > 0 ? 'done-with-notes' : 'done') : 'failed';
      if (result) {
        added += result.added;
        updated += result.updated;
        memoirs += result.memoir;
      } else {
        failures.push({ id, error });
      }
      checkpoint.sessions = checkpoint.sessions ?? {};
      checkpoint.sessions[id] = {
        status,
        at: new Date().toISOString(),
        turns: session.turns.length,
        lastTurn: result?.lastTurn ?? 0,
        added: result?.added ?? 0,
        updated: result?.updated ?? 0,
        memoir: result?.memoir ?? 0,
        attempts: attempt,
        error: error || (result?.errors?.slice(0, 3).join('；') ?? ''),
      };
      checkpoint.totals = {
        sessions: (checkpoint.totals?.sessions ?? 0) + (result ? 1 : 0),
        turns: (checkpoint.totals?.turns ?? 0) + (result?.turns ?? 0),
        added: (checkpoint.totals?.added ?? 0) + (result?.added ?? 0),
        updated: (checkpoint.totals?.updated ?? 0) + (result?.updated ?? 0),
        memoir: (checkpoint.totals?.memoir ?? 0) + (result?.memoir ?? 0),
        failed: (checkpoint.totals?.failed ?? 0) + (result ? 0 : 1),
      };
      checkpoint.updatedAt = new Date().toISOString();
      await writeCheckpoint(checkpointFile, checkpoint);
      await sleep(5);
    }
    processed += slice.length;
    console.log(`[deep-backfill] 进度 ${processed}/${Math.min(limit, sessions.length)} · 新增 ${added} · 更新 ${updated} · 回忆 ${memoirs}`);
  }

  const expired = await deep.expireTransient();
  const enrich = await deep.enrichMemoirLinks();
  const active = await store.listActive();
  const validIds = active.map((entry) => entry.id);
  const reconciled = await memoir.reconcile(validIds);
  const coverage = coverageOf(active);
  const memoirStats = await memoir.stats();
  const summary = {
    at: new Date().toISOString(),
    sessions: sessions.length,
    processed,
    added,
    updated,
    memoirs,
    expired: expired.expired,
    memoirLinksAdded: enrich.linked,
    memoirLinksChecked: enrich.checked,
    memoirLinksCleaned: reconciled.touched ?? 0,
    failures,
    coverageFilled: Object.values(coverage.counts).filter((count) => count > 0).length,
    coverageTotal: Object.keys(coverage.counts).length,
    activeCount: active.length,
    memoir: memoirStats,
  };
  checkpoint.summary = summary;
  await writeCheckpoint(checkpointFile, checkpoint);
  console.log('[deep-backfill] 完成');
  console.log(JSON.stringify(summary, null, 2));
  await store.close();
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[deep-backfill] 失败: ${String(error?.stack ?? error)}`);
    process.exitCode = 1;
  });
}
