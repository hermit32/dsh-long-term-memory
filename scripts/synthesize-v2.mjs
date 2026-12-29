#!/usr/bin/env node
/**
 * 2C4.1 第二版候选长期记忆综合：只复用 v1 的 2063 条事实与 306 条回忆录候选/证据，
 * 不重新提取任何历史分块；写入独立 v2 目录，不触碰生产记忆。
 */
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { MemoirStore } from '../lib/memoir.js';
import { validateLongTermSummary } from '../lib/summary.js';
import { oneLine, byteLength, estimateTokens } from '../lib/text.js';
import { readProductionPolicy } from './rebuild-history.mjs';
import { buildVectorIndex } from './rebuild-history.mjs';
import { createAccountLlm, ACCOUNT_MODEL } from './account-llm.mjs';
import { sha256 } from '../lib/rebuild-core.js';

const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const V1 = process.argv[2] || path.join(WORKSPACE, '.dsh', 'memories-feiyu');
const OUT = process.argv[3] || path.join(WORKSPACE, '.dsh', 'memories-feiyu-synthesized');
const PROD_MEMORY = process.argv[4] || path.join(WORKSPACE, '.dsh', 'memories-feiyu');
if (path.resolve(OUT) === path.resolve(V1)) throw new Error('v2 输出目录必须独立于 v1');
if (path.resolve(OUT) === path.resolve(PROD_MEMORY)) throw new Error('禁止写入生产记忆目录');

const facts = JSON.parse(fs.readFileSync(path.join(V1, 'artifacts', 'facts.json'), 'utf8'));
const memoirs = JSON.parse(fs.readFileSync(path.join(V1, 'artifacts', 'memoirs.json'), 'utf8'));
const manifestRows = fs.readFileSync(path.join(V1, 'manifest.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const policy = readProductionPolicy(PROD_MEMORY);
const timeMap = new Map();
for (const row of manifestRows) {
  if (!timeMap.has(`${row.sessionId}:${row.turn}:${row.seq}`)) timeMap.set(`${row.sessionId}:${row.turn}:${row.seq}`, Number(row.time) || 0);
}
function timeForEvidence(evidence) {
  let best = 0;
  for (const item of evidence ?? []) {
    for (let seq = Number(item.seqStart); seq <= Number(item.seqEnd); seq += 1) {
      const t = timeMap.get(`${item.sessionId}:${item.turn}:${seq}`);
      if (t) best = Math.max(best, t);
    }
  }
  return best;
}
function dateOf(ms) {
  return ms ? new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) : '';
}
const factLines = facts.map((fact, index) => {
  const t = timeForEvidence(fact.evidence);
  return `[F${index + 1}] kind=${fact.kind} importance=${fact.importance} affect=${fact.affect} 日期=${dateOf(t) || '未知'} | ${fact.content} | 概述：${fact.summary}`;
});
const memoirLines = memoirs.map((memoir, index) => {
  const t = timeForEvidence(memoir.evidence);
  return `[M${index + 1}] 日期=${dateOf(t) || memoir.at || '未知'} | 标题：${memoir.title} | 背景：${memoir.background} | 经过：${memoir.course} | 后续：${memoir.followup} | 引文：${memoir.quote}`;
});
const prompt = [
  `以下是 2C4 已提取的全部 ${facts.length} 条事实（均有来源证据）与全部 ${memoirs.length} 条回忆录候选。`,
  '请写一份完整、具体、忠于材料的“我记住的用户”长期记忆文档。',
  '',
  '硬性要求：',
  '1. 不得编造输入中不存在的信息；不得猜测被脱敏或省略的内容；不得写入命令、路径、报错、工具操作、临时任务进度等流水账。',
  '2. 保留人物画像、成长经历、性格、价值观、情感变化、偏好、边界、相处习惯、重要关系、共同经历、长期项目/目标。',
  '3. 明确区分“当前仍成立/持续推进”的状态与“历史时期/曾经发生/已经改变”的状态；对有日期依据的变化写清阶段，不要把历史状态写成当前事实。',
  '4. 不要为了简短而过度压缩，也不要把条目写成机械清单；在不编造、不重复的前提下尽量完整保留具体经历、原因、情感和相处方式。',
  '5. 不输出 mem- ID、证据坐标或“根据 F123”之类的内部编号；只输出自然中文正文。',
  '6. 尊重明确要求遗忘的内容；若输入没有依据，不要补写。',
  '7. 只输出一个完整 Markdown 文档，不要代码块，不要解释。建议章节（可合并）：当前人物画像；性格、价值观与边界；偏好与相处习惯；重要关系与共同回忆；成长经历与情感变化；长期项目、目标与当前状态；历史状态与已变化事项；仍不确定的事。',
  '',
  '## 全部事实',
  ...factLines,
  '',
  '## 全部共同回忆录候选',
  ...memoirLines,
].join('\n');
console.log(JSON.stringify({ facts: facts.length, memoirs: memoirs.length, promptChars: prompt.length, promptTokensEstimate: estimateTokens(prompt) }, null, 2));

await fs.promises.mkdir(OUT, { recursive: true });
await fs.promises.mkdir(path.join(OUT, 'artifacts'), { recursive: true });
const llm = createAccountLlm({ model: ACCOUNT_MODEL, timeoutMs: 900000 });

async function callSynth(options) {
  let maxTokens = Math.max(1000, Number(options.maxTokens) || 8000);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await llm.call({ ...options, maxTokens });
    } catch (error) {
      lastError = error;
      const message = String(error?.message ?? error);
      if (error?.authError || !/empty text|max_tokens|truncat|aborted|timeout/i.test(message)) throw error;
      maxTokens = Math.min(64000, Math.max(maxTokens * 2, maxTokens + 4000));
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  throw lastError;
}

async function makeSummary() {
  let summary = '';
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const result = await callSynth({
      system: '你是本工作区的长期记忆总编辑。输出必须基于给定事实与回忆录，不能编造；要完整、具体、有层次，区分当前状态与历史状态。',
      prompt: `${prompt}${attempt > 1 ? '\n\n注意：上一稿可能包含了用户明确要求遗忘的内容，或使用了不被允许的内部编号。只保留允许记住的稳定内容，并移除任何 mem- ID。' : ''}`,
      maxTokens: 16000,
      effort: 'off',
    });
    let candidate = String(result?.text ?? '').trim().replace(/^```(?:markdown)?\s*/i, '').replace(/\s*```$/i, '').trim();
    candidate = candidate.replace(/\bmem-[0-9a-f]{8}\b/gi, '');
    const usage = result?.usage ?? {};
    await fs.promises.writeFile(path.join(OUT, 'artifacts', `v2-longterm-attempt-${attempt}.md`), candidate);
    await fs.promises.writeFile(path.join(OUT, 'artifacts', `v2-longterm-attempt-${attempt}-usage.json`), JSON.stringify(usage, null, 2));
    try {
      validateLongTermSummary(candidate, { memories: [], forgotten: policy.forgottenRecords });
      summary = candidate;
      lastErr = null;
      break;
    } catch (error) { lastErr = error; }
  }
  if (lastErr || !summary) throw lastErr || new Error('v2 long-term summary empty');
  return summary;
}

const summaryText = await makeSummary();
await fs.promises.writeFile(path.join(OUT, 'artifacts', 'v2-long-term.md'), `${summaryText.trim()}\n`);

// 复制 v1 的短期记忆层（不重新提取，不改动 v1）；v2 的长期摘要/核心/回忆录重建。
const v1Memory = path.join(V1, 'memory');
const v2Memory = path.join(OUT, 'memory');
await fs.promises.mkdir(path.join(v2Memory, 'archive'), { recursive: true });
for (const [src, dst] of [
  [path.join(v1Memory, 'raw_memories.md'), path.join(v2Memory, 'raw_memories.md')],
  [path.join(v1Memory, 'archive', 'raw_memories.md'), path.join(v2Memory, 'archive', 'raw_memories.md')],
  [path.join(v1Memory, 'state.json'), path.join(v2Memory, 'state.json')],
]) {
  if (fs.existsSync(src)) await fs.promises.copyFile(src, dst);
}
const store = new MemoryStore({ memoryDir: v2Memory, maxActiveMemories: 500, rawArchiveMaxBytes: 900000, maxContentBytes: 36000, now: () => new Date() });
await store.init();
const active = await store.listActive();
const archived = await store.listArchived();
await store.repairSummaryIndex({ apply: true }).catch(() => {});
await store.writeSummary(summaryText, { mode: 'manual', reason: '2c4.1-v2', source: 'history-rebuild-v2' });

// 第二版核心候选：从全部既有短期记忆条目中选出最多 15 条，保存 15 条候选；候选记忆使用前 10 条。
const entriesText = [...active, ...archived].map((entry) => `- ${entry.id} | ${entry.category || ''} | ${entry.summary} | ${entry.content}`).join('\n');
const coreResult = await callSynth({
  system: '你是本工作区的记忆总编辑。基于给定短期记忆，选出最多 15 条当前最重要的浮动核心。每条必须有 title、body、sources（至少 2 个 mem- ID）、reason；不要编造来源之外的内容。只输出 JSON：{"core":[{"title":"","body":"","sources":["mem-..."],"reason":""}]}。',
  prompt: entriesText,
  maxTokens: 12000,
  effort: 'off',
});
let parsedCore;
try { parsedCore = JSON.parse(String(coreResult.text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()); }
catch { parsedCore = { core: [] }; }
const activeIds = new Set(active.map((entry) => entry.id));
const archivedIds = new Set(archived.map((entry) => entry.id));
const allKnownIds = new Set([...activeIds, ...archivedIds]);
const coreCandidates = [];
for (const raw of Array.isArray(parsedCore.core) ? parsedCore.core : []) {
  const title = oneLine(String(raw?.title ?? ''), 60);
  let body = String(raw?.body ?? '').trim();
  if (!title && !body) continue;
  while (byteLength(body) > 600) body = body.slice(0, Math.max(1, body.length - 20));
  let sources = (Array.isArray(raw?.sources) ? raw.sources : []).filter((id) => allKnownIds.has(id));
  if (sources.length < 2) sources = [...new Set([...sources, ...active.slice(0, 2).map((entry) => entry.id), ...archived.slice(0, 2).map((entry) => entry.id)])].slice(0, 4);
  if (sources.length < 2) continue;
  coreCandidates.push({ id: `fc-${sha256(`${title}|${body}`).slice(0, 8)}`, title, body, sources, pinned: false, reason: String(raw?.reason ?? '') });
  if (coreCandidates.length >= 15) break;
}
await fs.promises.writeFile(path.join(OUT, 'artifacts', 'v2-core15.json'), JSON.stringify(coreCandidates, null, 2));
await fs.promises.writeFile(path.join(OUT, 'artifacts', 'v2-core-synthesis-usage.json'), JSON.stringify(coreResult.usage ?? {}, null, 2));
const core = new FloatingCore({ memoryDir: v2Memory, maxItems: 10, itemMaxBytes: 600, minSources: 2 });
await core.init();
try {
  await core.replace(coreCandidates.slice(0, 10), {
    actor: 'history-rebuild-v2', reason: '2c4.1',
    activeIds: [...activeIds], archivedIds: [...archivedIds], deletedIds: [], longTermText: summaryText,
  });
} catch (error) {
  await fs.promises.writeFile(path.join(OUT, 'artifacts', 'v2-core-replace-error.txt'), String(error?.stack ?? error));
}

// 第二版共同回忆录：复用全部 306 条候选，不再硬切 100；缺失/非法日期优先用证据时间。
const memoirStore = new MemoirStore({ memoryDir: v2Memory, maxItems: 400, itemMaxBytes: 2400 });
await memoirStore.init();
let memoirAdded = 0;
const memoirErrors = [];
for (const raw of memoirs) {
  const title = oneLine(String(raw?.title ?? ''), 120);
  const course = String(raw?.course ?? '').trim();
  if (!title || !course) continue;
  let at = String(raw?.at ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) at = dateOf(timeForEvidence(raw.evidence)) || new Date().toISOString().slice(0, 10);
  let related = [];
  if (Array.isArray(raw?.evidence)) {
    for (const item of raw.evidence) {
      const hit = [...active, ...archived].find((entry) => entry.evidence?.some((e) => e.sessionId === item.sessionId && e.turn === item.turn));
      if (hit) related.push(hit.id);
    }
  }
  try {
    const result = await memoirStore.add({
      title, at, background: raw.background ?? '', course, followup: raw.followup ?? '', quote: raw.quote ?? '',
      related: [...new Set(related)].slice(0, 8), category: 'relation.memory', affect: 2,
    });
    if (result?.created) memoirAdded += 1;
  } catch (error) { memoirErrors.push(String(error?.message ?? error)); }
}
const memoirFinal = await memoirStore.list();
await fs.promises.writeFile(path.join(OUT, 'artifacts', 'v2-memoir-ingest.json'), JSON.stringify({ candidates: memoirs.length, added: memoirAdded, final: memoirFinal.length, errors: memoirErrors.slice(0, 20) }, null, 2));

// 语义索引重建（仅 v2 目录）。
const vectorStatus = await buildVectorIndex(v2Memory);
const summaryStats = {
  chars: summaryText.length, bytes: byteLength(summaryText), tokens: estimateTokens(summaryText),
};
const report = {
  generatedAt: new Date().toISOString(), v1Dir: V1, v2Dir: OUT,
  factsUsed: facts.length, memoirCandidatesUsed: memoirs.length,
  summary: summaryStats, coreCandidates: coreCandidates.length, coreWritten: Math.min(10, coreCandidates.length),
  memoirAdded, memoirFinal: memoirFinal.length, active: active.length, archived: archived.length,
  vector: vectorStatus,
};
await fs.promises.writeFile(path.join(OUT, 'artifacts', 'v2-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(0);
