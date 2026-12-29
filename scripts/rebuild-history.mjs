#!/usr/bin/env node
/**
 * 2C-4 全量历史重建 CLI。
 * - 只读源会话与生产遗忘策略；所有输出写入显式给的独立目录，不触碰生产记忆。
 * - 默认走 DeepSeek 账号 deepseek-flash；不提供官方 API 或第三方回退。
 * - 支持准备/抽取/综合/索引/检索测试/报告，全部可断点续跑。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { MemoirStore } from '../lib/memoir.js';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { VectorIndex } from '../lib/embedding/index-store.js';
import { EmbeddingClient } from '../lib/embedding/client.js';
import { searchMemories } from '../lib/search.js';
import { validateLongTermSummary } from '../lib/summary.js';
import { LONG_TERM_SYSTEM_PROMPT } from '../lib/curator.js';
import { estimateTokens, byteLength, oneLine } from '../lib/text.js';
import {
  REBUILD_SCHEMA, readSessionRecords, extractSessionUnits, buildChunks, chunkInputText,
  EXTRACT_SYSTEM_PROMPT, parseJsonObject, validateChunkOutput, dedupeFacts, categoryForKind,
  coverageOfChunks, buildUsageRecord, sanitizeForModel, sha256,
} from '../lib/rebuild-core.js';
import { createAccountLlm, fetchAccountModelInfo, ACCOUNT_MODEL } from './account-llm.mjs';

const __filename = fileURLToPath(import.meta.url);
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DEFAULT_SESSIONS_DIR = path.join(DSH_HOME, 'sessions');
const DEFAULT_WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const DEFAULT_MEMORY_DIR = path.join(DEFAULT_WORKSPACE, '.dsh', 'memories-feiyu');
const DEFAULT_TARGET_CHUNK_TOKENS = 12000;
const MAX_ATTEMPTS = 5;
const EXTRACT_MAX_TOKENS = 8000;
const LONG_TERM_MAX_TOKENS = 12000;
const STRUCTURED_MAX_TOKENS = 8000;

function nowIso() { return new Date().toISOString(); }

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) { args._.push(token); continue; }
    const key = token.slice(2);
    if (key === 'live' || key === 'dry-run' || key === 'no-index' || key === 'help') { args[key] = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) { args[key] = true; continue; }
    args[key] = value;
    index += 1;
  }
  return args;
}

async function readJsonIfExists(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

async function writeJsonAtomic(file, value) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await fs.promises.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.promises.rename(temp, file);
}

async function readSynthesisCheckpoint(outDir, name) {
  return readJsonIfExists(path.join(outDir, 'artifacts', 'synthesis', name), null);
}

async function writeSynthesisCheckpoint(outDir, name, value) {
  await writeJsonAtomic(path.join(outDir, 'artifacts', 'synthesis', name), value);
}

async function writeTextAtomic(file, value) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await fs.promises.writeFile(temp, String(value), 'utf8');
  await fs.promises.rename(temp, file);
}

function normalizeText(text) { return String(text ?? '').replace(/\s+/g, ' ').trim(); }
function hashNormalized(text) { return sha256(normalizeText(text)); }

function assertSafeOut(outDir, memoryDir, workspace) {
  const out = path.resolve(outDir);
  if (!outDir) throw new Error('--out 必填：必须显式指定独立重建目录');
  const productionMemory = path.resolve(memoryDir);
  if (out === path.resolve(workspace)) throw new Error(`拒绝写入工作区根目录：${out}`);
  if (out === productionMemory || out.startsWith(`${productionMemory}${path.sep}`)) {
    throw new Error(`拒绝写入生产记忆目录：${out}`);
  }
  const normalized = out.replace(/\//g, '\\').toLowerCase();
  if (normalized.includes('rescue') || normalized.includes('救援')) throw new Error('拒绝操作救援目录');
  return out;
}

/** 读取生产遗忘策略（只读）；不把遗忘正文写入日志或报告。 */
export function readProductionPolicy(memoryDir) {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(path.join(memoryDir, 'state.json'), 'utf8')); } catch { state = {}; }
  const tombstones = Array.isArray(state.tombstones) ? state.tombstones : [];
  const forgottenRecords = Array.isArray(state.longTermForgotten) ? state.longTermForgotten : [];
  const tombstoneHashes = new Set(tombstones.map((item) => String(item?.hash ?? '')).filter(Boolean));
  return {
    tombstones,
    forgottenRecords,
    tombstoneHashes,
    forgottenHashes: new Set(forgottenRecords.map((item) => String(item?.hash ?? '')).filter(Boolean)),
  };
}

/**
 * 准备重建计划：全部根会话 + 仅含独有真实用户内容的非根会话回合。
 * 返回的 manifestRows 保存来源引用，不保存原始生产正文路径之外的内容。
 */
export function prepareRebuildPlan({ sessionsDir = DEFAULT_SESSIONS_DIR, workspace = DEFAULT_WORKSPACE, targetTokens = DEFAULT_TARGET_CHUNK_TOKENS } = {}) {
  const records = readSessionRecords(sessionsDir, workspace);
  const roots = records.filter((record) => record.root);
  const nonRoots = records.filter((record) => !record.root);
  const rootExtracts = [];
  const rootUserHashes = new Set();
  const units = [];
  const images = [];
  const sourceSessions = new Map();
  for (const record of roots) {
    const extracted = extractSessionUnits({ ...record, sourceKind: 'root' });
    rootExtracts.push({ record, extracted });
    for (const unit of extracted.units) {
      if (unit.role === 'user') rootUserHashes.add(hashNormalized(unit.text));
      units.push(unit);
    }
    for (const image of extracted.images) images.push(image);
    if (extracted.units.length > 0) sourceSessions.set(record.id, { sourceKind: 'root', turns: new Set(extracted.units.map((unit) => unit.turn)) });
  }
  const nonRootIncluded = [];
  let nonRootUniqueMessages = 0;
  for (const record of nonRoots) {
    const extracted = extractSessionUnits({ ...record, sourceKind: 'non-root-unique' });
    const uniqueTurns = new Map();
    for (const unit of extracted.units) {
      if (unit.role !== 'user') continue;
      const key = hashNormalized(unit.text);
      if (rootUserHashes.has(key)) continue;
      if (!uniqueTurns.has(unit.turn)) uniqueTurns.set(unit.turn, new Set());
      uniqueTurns.get(unit.turn).add(key);
    }
    const uniqueMessageCount = new Set([...uniqueTurns.values()].flatMap((set) => [...set])).size;
    if (uniqueTurns.size === 0) continue;
    const selected = extracted.units.filter((unit) => uniqueTurns.has(unit.turn));
    const selectedImages = extracted.images.filter((image) => uniqueTurns.has(image.turn));
    nonRootIncluded.push({
      id: record.id, turns: [...uniqueTurns.keys()].sort((a, b) => a - b), units: selected.length, images: selectedImages.length,
      hasParentSession: Boolean(record.header?.parentSession), origin: record.header?.origin ?? null,
      delegationDepth: Number(record.header?.delegationDepth ?? 0), uniqueMessages: uniqueMessageCount,
    });
    nonRootUniqueMessages += uniqueMessageCount;
    for (const unit of selected) units.push(unit);
    for (const image of selectedImages) images.push(image);
    if (selected.length > 0) {
      sourceSessions.set(record.id, { sourceKind: 'non-root-unique', turns: new Set(uniqueTurns.keys()) });
    }
  }
  units.sort((a, b) => {
    // 2C4.1：按真实事件时间排序，而不是按 sessionId 字典序；相同时间再按会话/回合/seq。
    const ta = Number(a.time) || Number.MAX_SAFE_INTEGER;
    const tb = Number(b.time) || Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    const sa = sourceSessions.get(a.sessionId)?.sourceKind === 'root' ? 0 : 1;
    const sb = sourceSessions.get(b.sessionId)?.sourceKind === 'root' ? 0 : 1;
    if (sa !== sb) return sa - sb;
    if (a.sessionId !== b.sessionId) return String(a.sessionId).localeCompare(String(b.sessionId));
    if (a.turn !== b.turn) return a.turn - b.turn;
    if (a.seq !== b.seq) return a.seq - b.seq;
    return String(a.id).localeCompare(String(b.id));
  });
  const chunks = buildChunks(units, { targetTokens });
  const manifestRows = [];
  for (const chunk of chunks) {
    for (const item of chunk.items) manifestRows.push({
      unitId: item.unitId, originalUnitId: item.originalUnitId, sessionId: item.sessionId, sourceKind: item.sourceKind,
      turn: item.turn, seq: item.seq, role: item.role, label: item.label, part: item.part, partTotal: item.partTotal,
      textHash: sha256(item.text), tokens: estimateTokens(item.text), chunkId: chunk.id, time: item.time ?? null,
    });
  }
  const planHash = sha256(chunks.map((chunk) => `${chunk.id}:${sha256(chunk.items.map((item) => `${item.unitId}:${sha256(item.text)}`).join('|'))}`).join('\n'));
  return {
    schema: REBUILD_SCHEMA,
    sessionsDir, workspace,
    rootSessions: roots.length,
    emptyRootSessions: roots.filter((record) => extractSessionUnits({ ...record, sourceKind: 'root' }).units.length === 0).length,
    nonRootChecked: nonRoots.length,
    nonRootIncluded,
    nonRootUniqueMessages,
    sourceSessions,
    totalUnits: units.length,
    turns: [...new Set(manifestRows.map((row) => `${row.sessionId}:${row.turn}`))].length,
    images,
    chunks,
    manifestRows,
    planHash,
  };
}

function computeStatus(plan, state) {
  const states = new Map(Object.entries(state.chunks ?? {}).map(([id, value]) => [id, value]));
  const coverage = coverageOfChunks(plan.chunks, states);
  const sessionTotals = new Map();
  const sessionDone = new Map();
  for (const chunk of plan.chunks) {
    for (const item of chunk.items) {
      if (!sessionTotals.has(item.sessionId)) sessionTotals.set(item.sessionId, new Set());
      sessionTotals.get(item.sessionId).add(item.unitId);
      if (states.get(chunk.id)?.status === 'done') {
        if (!sessionDone.has(item.sessionId)) sessionDone.set(item.sessionId, new Set());
        sessionDone.get(item.sessionId).add(item.unitId);
      }
    }
  }
  const processedSessions = [...sessionTotals.entries()].filter(([id, set]) => [...set].every((unitId) => sessionDone.get(id)?.has(unitId))).length;
  const completedChunks = plan.chunks.filter((chunk) => states.get(chunk.id)?.status === 'done').length;
  const failedChunks = plan.chunks.filter((chunk) => states.get(chunk.id)?.status === 'failed').length;
  return {
    totalSessions: sessionTotals.size,
    processedSessions,
    totalTurns: coverage.totalTurns,
    processedTurns: coverage.doneTurns,
    totalChunks: plan.chunks.length,
    completedChunks,
    failedChunks,
    coverage,
  };
}

async function saveState(outDir, plan, state) {
  state.updatedAt = nowIso();
  const stats = computeStatus(plan, state);
  Object.assign(state, {
    totalSessions: stats.totalSessions, processedSessions: stats.processedSessions,
    totalTurns: stats.totalTurns, processedTurns: stats.processedTurns,
    totalChunks: stats.totalChunks, completedChunks: stats.completedChunks, failedChunks: stats.failedChunks,
    coverage: { sessions: stats.totalSessions ? Math.round(stats.processedSessions / stats.totalSessions * 1000) / 10 : 0, turns: stats.coverage.turns, chunks: stats.coverage.chunks },
    usage: state.usage ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, estimatedCostYuan: 0 },
  });
  await writeJsonAtomic(path.join(outDir, 'rebuild-state.json'), state);
  await writeJsonAtomic(path.join(outDir, 'rebuild-status.json'), {
    schema: '2c4-rebuild-status-v1', jobId: state.jobId, status: state.status, stage: state.stage, currentStage: state.currentStage,
    startedAt: state.startedAt, updatedAt: state.updatedAt, finishedAt: state.finishedAt ?? null,
    totalSessions: state.totalSessions, processedSessions: state.processedSessions,
    totalTurns: state.totalTurns, processedTurns: state.processedTurns,
    totalChunks: state.totalChunks, completedChunks: state.completedChunks, failedChunks: state.failedChunks,
    coverage: state.coverage, usage: state.usage, concurrency: state.concurrency, resumeCount: state.resumeCount,
    lastError: state.lastError ?? '', outputDir: outDir, sourceDir: state.sessionsDir,
    sessionSource: { rootSessions: state.rootSessions, nonRootChecked: state.nonRootChecked, nonRootIncluded: state.nonRootIncluded, nonRootUniqueMessages: state.nonRootUniqueMessages },
  });
}

function accumulateUsage(state, usage) {
  const current = state.usage ?? { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, estimatedCostYuan: 0 };
  const add = buildUsageRecord(usage);
  current.requests += add.requests;
  current.inputTokens += add.inputTokens;
  current.outputTokens += add.outputTokens;
  current.cacheReadTokens += add.cacheReadTokens;
  current.totalTokens += add.totalTokens;
  // 账户渠道按公开输入 1 元/M、输出 4 元/M 的保守估算，仅用于知情；不设费用上限。
  current.estimatedCostYuan = Math.round(((current.inputTokens + current.outputTokens) * 1 / 1_000_000 + current.outputTokens * 3 / 1_000_000) * 1e6) / 1e6;
  state.usage = current;
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** 综合阶段 low effort 会增加 thinking token；被 max_tokens 截断时提升预算重试同一渠道。 */
async function callSynth(llm, options) {
  let maxTokens = Math.max(1000, Number(options.maxTokens) || 4000);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await llm.call({ ...options, maxTokens });
    } catch (error) {
      lastError = error;
      const message = String(error?.message ?? error);
      if (error?.authError || !/empty text|max_tokens|truncat/i.test(message)) throw error;
      maxTokens = Math.min(64000, Math.max(maxTokens * 2, maxTokens + 4000));
      await sleep(1000);
    }
  }
  throw lastError;
}

async function callChunk(llm, chunk, index, total, context) {
  let lastError = null;
  let usage = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const strictRetry = attempt > 1 ? '\n\n上次输出没有可解析的 JSON 对象。请只输出一个合法 JSON 对象，不要 Markdown、不要解释、不要省略或截断 JSON。' : '';
      const result = await llm.call({
        system: EXTRACT_SYSTEM_PROMPT,
        prompt: `${chunkInputText(chunk, index, total)}${strictRetry}`,
        maxTokens: EXTRACT_MAX_TOKENS,
        effort: 'off',
      });
      usage = result.usage ?? {};
      const parsed = parseJsonObject(result.text);
      const validated = validateChunkOutput(parsed, chunk, context);
      return { ok: true, ...validated, usage, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (error?.authError) throw error;
      if (attempt < MAX_ATTEMPTS) await sleep(Math.min(30000, 1500 * 2 ** (attempt - 1)));
    }
  }
  return { ok: false, error: String(lastError?.message ?? lastError), usage: usage ?? {}, attempts: MAX_ATTEMPTS };
}

function planningError(error) { return `planning failed: ${String(error?.message ?? error)}`; }

/**
 * 执行重建。测试可注入 fake llm；真实运行使用账号渠道。
 */
export async function runRebuild(options = {}) {
  const outDir = assertSafeOut(options.out, options.memoryDir ?? DEFAULT_MEMORY_DIR, options.workspace ?? DEFAULT_WORKSPACE);
  const workspace = options.workspace ?? DEFAULT_WORKSPACE;
  const sessionsDir = options.sessionsDir ?? DEFAULT_SESSIONS_DIR;
  const memoryDir = options.memoryDir ?? DEFAULT_MEMORY_DIR;
  const targetTokens = Number(options.targetTokens ?? DEFAULT_TARGET_CHUNK_TOKENS);
  const maxChunks = options.maxChunks ? Number(options.maxChunks) : 0;
  const maxConcurrency = Math.max(1, Math.min(2, Number(options.concurrency ?? 2) || 2));
  const llm = options.llm ?? (options.live ? createAccountLlm({ model: options.model ?? ACCOUNT_MODEL }) : null);
  if (!llm && !options.dryRun) throw new Error('必须提供 --live 或测试用 llm');
  await fs.promises.mkdir(outDir, { recursive: true });

  const planPath = path.join(outDir, 'plan.json');
  let plan = await readJsonIfExists(planPath, null);
  let preparedNow = false;
  if (!plan) {
    plan = prepareRebuildPlan({ sessionsDir, workspace, targetTokens });
    preparedNow = true;
    await writeJsonAtomic(planPath, { ...plan, sourceSessions: undefined, manifestRows: undefined });
  }
  const policy = readProductionPolicy(memoryDir);
  const statePath = path.join(outDir, 'rebuild-state.json');
  let state = await readJsonIfExists(statePath, null);
  if (state && state.planHash && state.planHash !== plan.planHash) {
    throw new Error('输出目录已有不同来源计划；为避免混入不一致的记忆，请选择新的独立目录');
  }
  if (state?.status === 'completed' && options.force !== true) {
    return { ok: true, alreadyCompleted: true, outDir, status: state.status, coverage: state.coverage, usage: state.usage, report: state.report, vectorStatus: state.vectorStatus, retrieval: state.retrieval };
  }
  if (!state) {
    state = {
      schema: REBUILD_SCHEMA, jobId: `2c4-${Date.now()}`, planHash: plan.planHash, sessionsDir, workspace, memoryDir,
      outDir, startedAt: nowIso(), updatedAt: nowIso(), status: 'running', stage: 'prepared', currentStage: 'prepared',
      totalSessions: 0, processedSessions: 0, totalTurns: 0, processedTurns: 0, totalChunks: plan.chunks.length,
      completedChunks: 0, failedChunks: 0, coverage: { sessions: 0, turns: 0, chunks: 0 },
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, estimatedCostYuan: 0 },
      chunks: {}, concurrency: 1, maxConcurrency, resumeCount: 0, lastError: '',
      rootSessions: plan.rootSessions, nonRootChecked: plan.nonRootChecked,
      nonRootIncluded: plan.nonRootIncluded, nonRootUniqueMessages: plan.nonRootUniqueMessages,
    };
  } else {
    state.resumeCount = Number(state.resumeCount ?? 0) + 1;
    state.status = 'running';
    state.lastError = '';
    state.maxConcurrency = maxConcurrency;
  }
  state.stage = 'prepared';
  state.currentStage = 'prepared';
  const modelContext = Number(options.modelInfo?.context_window ?? options.modelInfo?.contextWindow ?? options.modelInfo?.context_length ?? options.modelInfo?.contextLength ?? 0) || 0;
  state.modelContextWindow = modelContext || state.modelContextWindow || null;
  state.modelInfoSource = modelContext ? 'account-model-listing' : 'unknown-fallback';
  if (preparedNow || !fs.existsSync(path.join(outDir, 'manifest.jsonl'))) {
    await writeTextAtomic(path.join(outDir, 'manifest.jsonl'), plan.manifestRows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  }
  if (preparedNow || !fs.existsSync(path.join(outDir, 'coverage.json'))) {
    await writeJsonAtomic(path.join(outDir, 'coverage.json'), {
      totalUnits: plan.totalUnits, totalTurns: plan.turns, totalChunks: plan.chunks.length, images: plan.images,
      rootSessions: plan.rootSessions, emptyRootSessions: plan.emptyRootSessions, nonRootChecked: plan.nonRootChecked,
      nonRootIncluded: plan.nonRootIncluded, nonRootUniqueMessages: plan.nonRootUniqueMessages,
      forgottenTombstones: policy.tombstones.length, forgottenLongTerm: policy.forgottenRecords.length,
    });
  }
  await saveState(outDir, plan, state);
  if (options.dryRun) return { ok: true, dryRun: true, plan: { rootSessions: plan.rootSessions, totalUnits: plan.totalUnits, turns: plan.turns, chunks: plan.chunks.length, images: plan.images.length, nonRootChecked: plan.nonRootChecked, nonRootIncluded: plan.nonRootIncluded }, outDir };

  // ---- extraction ----
  state.stage = 'extracting';
  state.currentStage = 'extracting';
  await saveState(outDir, plan, state);
  const pendingIndexes = plan.chunks.map((chunk, index) => ({ chunk, index })).filter(({ chunk }) => state.chunks[chunk.id]?.status !== 'done');
  let processedNow = 0;
  let consecutiveSuccess = 0;
  const context = { tombstoneHashes: policy.tombstoneHashes, forgottenRecords: policy.forgottenRecords };
  let cursor = 0;
  while (cursor < pendingIndexes.length) {
    if (maxChunks > 0 && processedNow >= maxChunks) break;
    const concurrency = state.concurrency >= 2 ? 2 : 1;
    const batch = [];
    while (batch.length < concurrency && cursor < pendingIndexes.length && (maxChunks === 0 || processedNow + batch.length < maxChunks)) {
      batch.push(pendingIndexes[cursor++]);
    }
    if (batch.length === 0) break;
    const results = await Promise.all(batch.map(async ({ chunk, index }) => {
      const result = await callChunk(llm, chunk, index, plan.chunks.length, context);
      return { chunk, result };
    }));
    for (const { chunk, result } of results) {
      processedNow += 1;
      if (result.usage) accumulateUsage(state, result.usage);
      if (result.ok) {
        state.chunks[chunk.id] = { status: 'done', attempts: result.attempts, updatedAt: nowIso(), facts: result.facts.length, memoirs: result.memoirs.length, dropped: result.dropped.length };
        await writeJsonAtomic(path.join(outDir, 'artifacts', 'chunks', `${chunk.id}.json`), { chunkId: chunk.id, facts: result.facts, memoirs: result.memoirs, dropped: result.dropped });
        consecutiveSuccess += 1;
        if (state.concurrency < state.maxConcurrency && consecutiveSuccess >= 10) state.concurrency = Math.min(state.maxConcurrency, 2);
      } else {
        state.chunks[chunk.id] = { status: 'failed', attempts: result.attempts, updatedAt: nowIso(), error: result.error };
        state.lastError = result.error;
        consecutiveSuccess = 0;
      }
      await saveState(outDir, plan, state);
      if (result.error && /401|403|account token/i.test(result.error)) {
        state.status = 'failed'; state.stage = 'extracting'; state.lastError = result.error;
        state.finishedAt = nowIso();
        await saveState(outDir, plan, state);
        throw new Error(`账号鉴权失败，未切换渠道：${result.error}`);
      }
    }
    if (state.concurrency >= 2 && consecutiveSuccess >= 10) state.concurrency = 2;
  }
  const statusAfterExtract = computeStatus(plan, state);
  const remaining = plan.chunks.filter((chunk) => state.chunks[chunk.id]?.status !== 'done').length;
  if (remaining > 0) {
    state.status = maxChunks > 0 ? 'paused' : (statusAfterExtract.failedChunks > 0 ? 'partial' : 'paused');
    state.stage = 'extracting';
    state.currentStage = 'extracting';
    await saveState(outDir, plan, state);
    return { ok: remaining === 0, partial: true, remainingChunks: remaining, outDir, status: state.status, coverage: state.coverage, usage: state.usage };
  }

  // ---- synthesis ----
  state.stage = 'synthesizing';
  state.currentStage = 'synthesizing';
  await saveState(outDir, plan, state);
  const artifactsDir = path.join(outDir, 'artifacts');
  const allFacts = [];
  const allMemoirs = [];
  for (const chunk of plan.chunks) {
    const artifact = await readJsonIfExists(path.join(artifactsDir, 'chunks', `${chunk.id}.json`), null);
    if (artifact) { allFacts.push(...(artifact.facts ?? [])); allMemoirs.push(...(artifact.memoirs ?? [])); }
  }
  const facts = dedupeFacts(allFacts);
  await writeJsonAtomic(path.join(artifactsDir, 'facts.json'), facts);
  await writeJsonAtomic(path.join(artifactsDir, 'memoirs.json'), allMemoirs);
  const memoryOut = path.join(outDir, 'memory');
  await fs.promises.mkdir(memoryOut, { recursive: true });
  const store = new MemoryStore({
    memoryDir: memoryOut, maxActiveMemories: 500, rawArchiveMaxBytes: 900000,
    maxContentBytes: 36000, now: () => new Date(),
  });
  await store.init();
  const existing = await store.listRaw().catch(() => []);
  const existingFingerprints = new Set(existing.map((entry) => sha256(normalizeText(entry.content))));
  const idByFact = new Map();
  const createdEntries = [];
  const unitTimeMap = new Map();
  for (const chunk of plan.chunks ?? []) {
    for (const item of chunk.items ?? []) {
      const key = `${item.sessionId}:${item.turn}:${item.seq}`;
      if (!unitTimeMap.has(key)) unitTimeMap.set(key, Number(item.time) || 0);
    }
  }
  const evidenceTimeOf = (fact) => {
    let latest = 0;
    for (const ev of fact.evidence ?? []) {
      for (let seq = Number(ev.seqStart); seq <= Number(ev.seqEnd); seq += 1) {
        latest = Math.max(latest, unitTimeMap.get(`${ev.sessionId}:${ev.turn}:${seq}`) || 0);
      }
    }
    return latest;
  };
  const isoOffset = (ms) => `${new Date(ms + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`;
  for (const fact of facts) {
    const key = sha256(normalizeText(fact.content));
    if (existingFingerprints.has(key)) {
      const found = existing.find((entry) => sha256(normalizeText(entry.content)) === key);
      if (found) { idByFact.set(fact, found.id); createdEntries.push(found); }
      continue;
    }
    try {
      const firstEvidence = fact.evidence?.[0] ?? {};
      const observedTime = evidenceTimeOf(fact);
      const createdAt = observedTime ? isoOffset(observedTime) : undefined;
      const entry = await store.add({
        content: fact.content, summary: fact.summary, tags: [...new Set([fact.kind, ...(fact.tags ?? [])])].slice(0, 8),
        category: categoryForKind(fact.kind, fact), importance: fact.importance, affect: fact.affect, confidence: fact.confidence,
        ...(createdAt ? { createdAt, observedAt: createdAt } : {}),
        source: 'history-rebuild', context: `2c4 rebuild ${firstEvidence.sessionId ?? ''}`, sourceType: 'history-rebuild',
        evidence: fact.evidence, quote: firstEvidence.quote ?? '', trace: `${firstEvidence.sessionId ?? ''}#${firstEvidence.turn ?? ''}:${firstEvidence.seqStart ?? ''}-${firstEvidence.seqEnd ?? ''}`,
        dedupe: true,
      });
      idByFact.set(fact, entry.id);
      createdEntries.push(entry);
      existingFingerprints.add(key);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (error?.code === 'DUPLICATE_MEMORY' || message.includes('未重复创建')) continue;
      state.lastError = `short-term add: ${message}`;
    }
  }
  await saveState(outDir, plan, state);
  const activeEntries = await store.listActive();

  // ---- long-term summary (low effort, map-reduce if facts are large) ----
  const factLines = facts.map((fact, index) => `[F${index + 1}] kind=${fact.kind} importance=${fact.importance} affect=${fact.affect} | ${fact.content} | 证据: ${fact.evidence.map((item) => `${item.sessionId}#${item.turn}@${item.seqStart}-${item.seqEnd}`).join(', ')}`);
  const summarizeNotes = async (notes, round = 0) => {
    if (!notes.length) return '';
    if (estimateTokens(notes.join('\n')) <= 14000 || round >= 2) return notes.join('\n');
    const batches = batchLinesByTokens(notes, 12000);
    const next = [];
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      const key = `merge-${round}-${String(batchIndex).padStart(3, '0')}-${sha256(batch.join('\n')).slice(0, 12)}.json`;
      let result = await readSynthesisCheckpoint(outDir, key);
      if (!result) {
        result = await callSynth(llm, {
          system: '你是本工作区长期记忆重建的中间整理器。把这一批事实整理成简洁但完整的长期记忆要点，保留具体经历、偏好、关系、情感与相处方式；不要编造，不要出现命令/路径/排障流水账。只输出要点文本。',
          prompt: `这是第 ${round + 1} 轮归并。请整理以下要点：\n\n${batch.join('\n')}`,
          maxTokens: 8000, effort: 'off',
        });
        await writeSynthesisCheckpoint(outDir, key, { text: String(result.text ?? ''), usage: result.usage ?? {} });
        accumulateUsage(state, result.usage ?? {});
        await saveState(outDir, plan, state);
      }
      next.push(String(result.text ?? '').trim());
    }
    return summarizeNotes(next, round + 1);
  };
  let summaryText = '';
  if (facts.length > 0) {
    const factBatches = batchLinesByTokens(factLines, 12000);
    const notes = [];
    for (let batchIndex = 0; batchIndex < factBatches.length; batchIndex += 1) {
      const batch = factBatches[batchIndex];
      const key = `fact-batch-${String(batchIndex).padStart(3, '0')}-${sha256(batch.join('\n')).slice(0, 12)}.json`;
      let result = await readSynthesisCheckpoint(outDir, key);
      if (!result) {
        result = await callSynth(llm, {
          system: '你是本工作区长期记忆重建的分批整理器。完整阅读本批事实，输出长期记忆要点；保留人物、经历、偏好、关系、边界、情感变化、共同回忆和相处方式；不要编造，不要输出代码/命令/路径/排障过程。只输出要点文本。',
          prompt: batch.join('\n'),
          maxTokens: 8000, effort: 'off',
        });
        await writeSynthesisCheckpoint(outDir, key, { text: String(result.text ?? ''), usage: result.usage ?? {} });
        accumulateUsage(state, result.usage ?? {});
        await saveState(outDir, plan, state);
      }
      notes.push(String(result.text ?? '').trim());
    }
    const compactNotes = await summarizeNotes(notes);
    const finalKey = `final-longterm-${sha256(compactNotes).slice(0, 16)}.json`;
    const cachedFinal = await readSynthesisCheckpoint(outDir, finalKey);
    let lastErr = null;
    if (cachedFinal?.text) {
      try {
        validateLongTermSummary(cachedFinal.text, { memories: activeEntries, forgotten: policy.forgottenRecords });
        summaryText = cachedFinal.text;
      } catch (error) { lastErr = error; }
    }
    for (let attempt = 1; !summaryText && attempt <= 2; attempt += 1) {
      const result = await callSynth(llm, {
        system: LONG_TERM_SYSTEM_PROMPT + '\n\n2C-4 重建要求：这是从全部历史重建的最终长期记忆。请保留完整的人物画像、重要经历、情感变化、共同回忆和个性化相处方式；不要输出工具流水账；不要编造；只输出完整 Markdown 文档，不要代码块。',
        prompt: `${compactNotes}\n\n${attempt > 1 ? '注意：上一稿可能包含了用户明确要求遗忘的内容。只保留用户允许记住的内容，删除任何曾被要求遗忘的内容。' : ''}`,
        maxTokens: LONG_TERM_MAX_TOKENS, effort: 'low',
      });
      accumulateUsage(state, result.usage ?? {});
      const candidate = String(result.text ?? '').trim().replace(/^```(?:markdown)?\s*/i, '').replace(/\s*```$/i, '').trim();
      try {
        validateLongTermSummary(candidate, { memories: activeEntries, forgotten: policy.forgottenRecords });
        summaryText = candidate;
        await writeSynthesisCheckpoint(outDir, finalKey, { text: candidate, usage: result.usage ?? {} });
        await saveState(outDir, plan, state);
        lastErr = null;
        break;
      } catch (error) { lastErr = error; }
    }
    if (lastErr) throw lastErr;
    await store.writeSummary(summaryText, { mode: 'manual', reason: '2c4-rebuild', source: 'history-rebuild' });
  } else {
    summaryText = '# 我记住的用户\n\n本轮历史重建没有提取到可保留的长期事实。';
    await store.writeSummary(summaryText, { mode: 'manual', reason: '2c4-rebuild', source: 'history-rebuild' });
  }

  // ---- floating core + memoir synthesis ----
  const entriesForSynth = activeEntries.map((entry) => `- ${entry.id} | ${entry.category ?? ''} | ${entry.summary} | ${entry.content}`);
  let coreItems = [];
  let generatedMemoirs = [];
  if (activeEntries.length > 0) {
    try {
      const key = `structured-${sha256(entriesForSynth.join('\n')).slice(0, 16)}.json`;
      let checked = await readSynthesisCheckpoint(outDir, key);
      if (!checked) {
        const synth = await callSynth(llm, {
          system: '你是本工作区的记忆整理器。基于已重建的短期记忆，选出当前最重要的浮动核心（最多 8 条，每条至少 2 个 mem- 来源）并整理 3-8 条共同回忆录。只输出 JSON：{"core":[{"title":"","body":"","sources":["mem-..."],"reason":""}],"memoirs":[{"title":"","at":"YYYY-MM-DD","background":"","course":"","followup":"","quote":"","related":["mem-..."]}]}。不要编造来源之外的内容。',
          prompt: entriesForSynth.join('\n'),
          maxTokens: STRUCTURED_MAX_TOKENS, effort: 'off',
        });
        accumulateUsage(state, synth.usage ?? {});
        const parsed = parseJsonObject(synth.text);
        checked = {
          core: Array.isArray(parsed.core) ? parsed.core : [],
          memoirs: Array.isArray(parsed.memoirs) ? parsed.memoirs : [],
          usage: synth.usage ?? {},
        };
        await writeSynthesisCheckpoint(outDir, key, checked);
        await saveState(outDir, plan, state);
      }
      coreItems = Array.isArray(checked.core) ? checked.core : [];
      generatedMemoirs = Array.isArray(checked.memoirs) ? checked.memoirs : [];
    } catch (error) {
      state.lastError = `structured synthesis fallback: ${String(error?.message ?? error)}`;
    }
  }
  const activeIds = new Set(activeEntries.map((entry) => entry.id));
  const core = new FloatingCore({ memoryDir: memoryOut, maxItems: 10, itemMaxBytes: 600, minSources: 2 });
  await core.init();
  const coreToWrite = [];
  for (const raw of coreItems.slice(0, 8)) {
    const title = oneLine(String(raw?.title ?? ''), 60);
    let body = String(raw?.body ?? '').trim();
    if (!title && !body) continue;
    while (byteLength(body) > 600) body = body.slice(0, Math.max(1, body.length - 20));
    let sources = (Array.isArray(raw?.sources) ? raw.sources : []).filter((id) => activeIds.has(id));
    if (sources.length < 2) {
      const fallback = activeEntries.slice(0, 2).map((entry) => entry.id);
      sources = [...new Set([...sources, ...fallback])].slice(0, 4);
    }
    if (sources.length < 2) continue;
    coreToWrite.push({ id: `fc-${sha256(`${title}|${body}`).slice(0, 8)}`, title, body, sources, pinned: false });
  }
  if (coreToWrite.length > 0) {
    try {
      await core.replace(coreToWrite, {
        actor: 'history-rebuild', reason: '2c4 rebuild',
        activeIds: [...activeIds], archivedIds: [], deletedIds: [], longTermText: summaryText,
      });
    } catch (error) { state.lastError = `core replace: ${String(error?.message ?? error)}`; }
  }
  const memoirStore = new MemoirStore({ memoryDir: memoryOut, maxItems: 400, itemMaxBytes: 2400 });
  await memoirStore.init();
  const memoirCandidates = [...allMemoirs, ...generatedMemoirs];
  const memoirStats = { candidates: memoirCandidates.length, attempted: 0, added: 0, duplicate: 0, invalid: 0, capacitySkipped: 0, errors: [], overflow: [] };
  for (const raw of memoirCandidates) {
    const title = oneLine(String(raw?.title ?? ''), 120);
    const course = String(raw?.course ?? '').trim();
    if (!title || !course) { memoirStats.invalid += 1; continue; }
    let at = String(raw?.at ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) at = nowIso().slice(0, 10);
    let related = (Array.isArray(raw?.related) ? raw.related : []).filter((id) => activeIds.has(id));
    if (related.length === 0 && Array.isArray(raw?.evidence)) {
      const ids = [];
      for (const item of raw.evidence) {
        const hit = activeEntries.find((entry) => entry.evidence?.some((e) => e.sessionId === item.sessionId && e.turn === item.turn));
        if (hit) ids.push(hit.id);
      }
      related = ids.slice(0, 8);
    }
    memoirStats.attempted += 1;
    try {
      const result = await memoirStore.add({ title, at, background: raw.background ?? '', course, followup: raw.followup ?? '', quote: raw.quote ?? '', related, category: 'relation.memory' });
      if (result?.created) memoirStats.added += 1;
      else if (result?.duplicate) memoirStats.duplicate += 1;
    } catch (error) {
      const message = String(error?.message ?? error);
      if (message.includes('上限') || message.includes('达到上限')) {
        memoirStats.capacitySkipped += 1;
        memoirStats.overflow.push({ title, at, background: raw.background ?? '', course, followup: raw.followup ?? '', quote: raw.quote ?? '', related });
      } else {
        memoirStats.errors.push(message);
        state.lastError = `memoir add: ${message}`;
      }
    }
  }
  await fs.promises.mkdir(path.join(outDir, 'artifacts'), { recursive: true });
  await writeJsonAtomic(path.join(outDir, 'artifacts', 'memoir-ingest.json'), memoirStats);
  if (memoirStats.overflow.length > 0) await writeJsonAtomic(path.join(outDir, 'artifacts', 'memoir-overflow.json'), memoirStats.overflow);

  // ---- semantic index ----
  let vectorStatus = { skipped: true, reason: 'no-index-option' };
  if (options.noIndex !== true) {
    state.currentStage = 'indexing';
    await saveState(outDir, plan, state);
    try {
      vectorStatus = await buildVectorIndex(memoryOut);
    } catch (error) {
      vectorStatus = { ok: false, error: String(error?.message ?? error) };
      state.lastError = `vector index: ${vectorStatus.error}`;
    }
  } else {
    vectorStatus = { skipped: true, reason: 'no-index-option' };
  }

  // ---- retrieval tests + report ----
  state.currentStage = 'tests';
  await saveState(outDir, plan, state);
  const retrieval = await runRetrievalTests({ outDir, plan, newStore: store, activeEntries, memoryDir });
  const report = await writeReports({ outDir, plan, state, facts, allMemoirs, activeEntries, summaryText, coreItems: coreToWrite, vectorStatus, retrieval, policy });
  state.status = 'completed';
  state.stage = 'completed';
  state.currentStage = 'completed';
  state.finishedAt = nowIso();
  state.report = report;
  state.vectorStatus = vectorStatus;
  state.retrieval = retrieval.summary;
  await saveState(outDir, plan, state);
  return { ok: true, outDir, status: state.status, coverage: state.coverage, usage: state.usage, vectorStatus, retrieval: retrieval.summary, report };
}

function batchLinesByTokens(lines, targetTokens) {
  const batches = [];
  let current = [];
  let tokens = 0;
  for (const line of lines ?? []) {
    const t = estimateTokens(line) + 2;
    if (current.length > 0 && tokens + t > targetTokens) { batches.push(current); current = []; tokens = 0; }
    current.push(line);
    tokens += t;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export async function buildVectorIndex(memoryDir) {
  const store = new MemoryStore({ memoryDir, now: () => new Date() });
  await store.init();
  const active = await store.listActive();
  const archived = await store.listArchived();
  const summary = await store.readSummary();
  const core = new FloatingCore({ memoryDir });
  await core.init();
  const memoir = new MemoirStore({ memoryDir });
  await memoir.init();
  const items = [];
  for (const entry of active) items.push({ source: 'active', id: entry.id, text: `${entry.summary}\n${entry.content}`.trim(), status: 'current' });
  for (const entry of archived) items.push({ source: 'archive', id: entry.id, text: `${entry.summary}\n${entry.content}`.trim(), status: 'current' });
  for (const section of splitSummarySections(summary)) items.push({ source: 'summary', id: `summary:${sha256(section.title).slice(0, 8)}`, text: section.text, status: 'current' });
  for (const item of core.list()) items.push({ source: 'core', id: item.id, text: `${item.title}\n${item.body}`.trim(), status: 'current' });
  for (const item of await memoir.list()) items.push({ source: 'memoir', id: item.id, text: `${item.title}\n${item.background}\n${item.course}\n${item.followup}`.trim(), status: 'historical' });
  if (items.length === 0) return { skipped: true, reason: 'empty' };
  const client = new EmbeddingClient({
    embeddingEnabled: true, embeddingThreads: 4, embeddingIdleSeconds: 900,
    embeddingColdTimeoutMs: 30000, embeddingWarmTimeoutMs: 8000, embeddingBatchSize: 16,
    embeddingPython: DEFAULT_CONFIG.embeddingPython,
    embeddingWorker: DEFAULT_CONFIG.embeddingWorker,
    embeddingModelDir: DEFAULT_CONFIG.embeddingModelDir,
  });
  const index = new VectorIndex({ dir: path.join(memoryDir, 'vectors'), dim: 1024, modelTag: 'bge-m3-onnx-int8', modelVersion: 'v1' });
  try {
    const built = await index.buildAtomically(items, async (texts) => {
      const result = await client.embedBatch(texts, { batchSize: Math.max(1, Math.min(16, texts.length)) });
      return result.vectors;
    }, { batchSize: 16 });
    return { ok: true, ...built, items: items.length };
  } finally {
    try { await client.shutdown?.(); } catch { /* ignore */ }
  }
}

function splitSummarySections(text) {
  const out = [];
  let current = { title: '', lines: [] };
  for (const line of String(text ?? '').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (current.title || current.lines.some((row) => row.trim())) out.push({ title: current.title || '未命名小节', text: current.lines.join('\n').trim() });
      current = { title: heading[1], lines: [] };
    } else current.lines.push(line);
  }
  if (current.title || current.lines.some((row) => row.trim())) out.push({ title: current.title || '未命名小节', text: current.lines.join('\n').trim() });
  return out.filter((section) => section.text);
}

async function runRetrievalTests({ outDir, plan, newStore, activeEntries, memoryDir }) {
  const oldDir = path.join(outDir, 'old-snapshot');
  await fs.promises.mkdir(oldDir, { recursive: true });
  for (const name of ['raw_memories.md', 'memory_summary.md', 'floating_core.md', 'memoir.md', 'state.json']) {
    const source = path.join(memoryDir, name);
    if (fs.existsSync(source)) await fs.promises.copyFile(source, path.join(oldDir, name));
  }
  let oldEntries = [];
  try {
    const oldStore = new MemoryStore({ memoryDir: oldDir, now: () => new Date() });
    await oldStore.init();
    oldEntries = await oldStore.listActive();
  } catch { oldEntries = []; }
  const queries = [];
  const seen = new Set();
  for (const chunk of plan.chunks) {
    for (const item of chunk.items) {
      if (item.role !== 'user' || item.label !== '用户') continue;
      const query = oneLine(item.text, 160);
      if (!query || seen.has(query)) continue;
      seen.add(query);
      queries.push(query);
      if (queries.length >= 16) break;
    }
    if (queries.length >= 16) break;
  }
  const results = [];
  for (const query of queries) {
    const newHits = searchMemories(activeEntries, { query, limit: 5 });
    const oldHits = searchMemories(oldEntries, { query, limit: 5 });
    results.push({ query, newHits: newHits.length, oldHits: oldHits.length, newTop: newHits[0]?.score ?? 0, oldTop: oldHits[0]?.score ?? 0 });
  }
  const withHit = (key) => results.filter((item) => item[key] > 0).length;
  const summary = {
    queries: results.length,
    newHitRate: results.length ? Math.round(withHit('newHits') / results.length * 1000) / 10 : 0,
    oldHitRate: results.length ? Math.round(withHit('oldHits') / results.length * 1000) / 10 : 0,
    newEntries: activeEntries.length,
    oldEntries: oldEntries.length,
  };
  await writeJsonAtomic(path.join(outDir, 'reports', 'retrieval-tests.json'), { summary, results });
  return { summary, results };
}

async function writeReports({ outDir, plan, state, facts, allMemoirs, activeEntries, summaryText, coreItems, vectorStatus, retrieval, policy }) {
  const core = new FloatingCore({ memoryDir: path.join(outDir, 'memory') });
  await core.init();
  const memoir = new MemoirStore({ memoryDir: path.join(outDir, 'memory') });
  await memoir.init();
  const coreCount = core.list().length;
  const memoirItems = await memoir.list();
  const reportDir = path.join(outDir, 'reports');
  await fs.promises.mkdir(reportDir, { recursive: true });
  const data = {
    generatedAt: nowIso(), rootSessions: plan.rootSessions, emptyRootSessions: plan.emptyRootSessions,
    nonRootChecked: plan.nonRootChecked, nonRootIncluded: plan.nonRootIncluded, nonRootUniqueMessages: plan.nonRootUniqueMessages,
    units: plan.totalUnits, turns: plan.turns, chunks: plan.chunks.length, images: plan.images.length,
    facts: facts.length, memoirCandidates: allMemoirs.length, activeEntries: activeEntries.length,
    coreItems: coreCount, memoirItems: memoirItems.length, vector: vectorStatus, retrieval: retrieval.summary,
    usage: state.usage, coverage: state.coverage, forgottenTombstones: policy.tombstones.length,
    forgottenLongTerm: policy.forgottenRecords.length,
  };
  await writeJsonAtomic(path.join(reportDir, 'report-data.json'), data);
  const lines = [
    '# 2C-4 全量历史记忆重建报告（草稿）',
    '',
    `生成时间：${data.generatedAt}`,
    '',
    '## 覆盖',
    `- 根会话：${data.rootSessions}（空会话 ${data.emptyRootSessions}）`,
    `- 非根会话检查：${data.nonRootChecked}；独有真实用户内容纳入会话数：${data.nonRootIncluded.length}；独有真实用户消息：${data.nonRootUniqueMessages}`,
    `- 历史回合：${data.turns}；重建单元：${data.units}；分块：${data.chunks}；未解析图片引用：${data.images}`,
    `- 覆盖率：${JSON.stringify(state.coverage)}`,
    '',
    '## 新记忆规模',
    `- 短期记忆：${data.activeEntries} 条`,
    `- 长期摘要：${byteLength(summaryText)} B / 约 ${estimateTokens(summaryText)} tokens`,
    `- 浮动核心：${coreCount} 条`,
    `- 共同回忆录：${memoirItems.length} 条`,
    `- 语义索引：${JSON.stringify(vectorStatus)}`,
    '',
    '## Token 用量',
    `- 请求：${state.usage.requests}；输入：${state.usage.inputTokens}；输出：${state.usage.outputTokens}；缓存读取：${state.usage.cacheReadTokens}`,
    `- 总 Token：${state.usage.totalTokens}；估算费用：¥${state.usage.estimatedCostYuan}（不设累计上限）`,
    '',
    '## 检索测试',
    `- 查询数：${retrieval.summary.queries}；新命中率：${retrieval.summary.newHitRate}%；旧命中率：${retrieval.summary.oldHitRate}%`,
    '',
    '## 遗忘与脱敏',
    `- 读取生产墓碑 ${policy.tombstones.length} 条、长期遗忘 ${policy.forgottenRecords.length} 条；重建输出经过匹配/近似过滤。`,
    '- 工具内容已脱敏凭据、邮箱、手机号、本机用户名；图片仅保留来源引用，未解析图片已记录。',
    '',
    '## 注意',
    '- 本报告为草稿；正式替换生产记忆/部署新版插件前需人工审核。',
  ];
  await writeTextAtomic(path.join(reportDir, 'rebuild-report.md'), lines.join('\n'));
  return { dataPath: path.join(reportDir, 'report-data.json'), reportPath: path.join(reportDir, 'rebuild-report.md'), summary: data };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/rebuild-history.mjs --out <独立目录> [--live] [--dry-run] [--max-chunks N] [--target-chunk-tokens 12000] [--concurrency 2] [--no-index]');
    return;
  }
  if (!args.out) throw new Error('--out 必填');
  const live = args.live === true;
  const modelInfo = live ? await fetchAccountModelInfo({ model: args.model ?? ACCOUNT_MODEL }) : null;
  const result = await runRebuild({
    out: args.out, live, dryRun: args['dry-run'] === true, maxChunks: args['max-chunks'],
    targetTokens: args['target-chunk-tokens'], concurrency: args.concurrency, noIndex: args['no-index'] === true,
    model: args.model ?? ACCOUNT_MODEL, sessionsDir: args['sessions-dir'], workspace: args.workspace, memoryDir: args['memory-dir'],
    modelInfo,
  });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main()
    .then(() => { process.exit(0); })
    .catch((error) => { console.error(String(error?.stack ?? error)); process.exit(1); });
}
