#!/usr/bin/env node
/** 2C4.1：从已重建事实中抽样，生成跨主题检索测试集（含预期事实 ID）。 */
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore, contentFingerprint } from '../lib/store.js';
import { createAccountLlm, ACCOUNT_MODEL } from './account-llm.mjs';

const WORKSPACE = process.env.DSH_MEMORY_WORKSPACE || process.cwd();
const V1 = process.argv[2] || path.join(WORKSPACE, '.dsh', 'memories-feiyu');
const V2_MEMORY = process.argv[3] || V1;
const OUT = process.argv[4] || path.join(WORKSPACE, 'retrieval-testset-v2.json');

const facts = JSON.parse(fs.readFileSync(path.join(V1, 'artifacts', 'facts.json'), 'utf8'));
const manifestRows = fs.readFileSync(path.join(V1, 'manifest.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const timeMap = new Map();
for (const row of manifestRows) timeMap.set(`${row.sessionId}:${row.turn}:${row.seq}`, Number(row.time) || 0);
const store = new MemoryStore({ memoryDir: V2_MEMORY, now: () => new Date() });
await store.init();
const active = await store.listActive();
const archived = await store.listArchived();
const archivedIds = new Set(archived.map((entry) => entry.id));
const byFingerprint = new Map([...active, ...archived].map((entry) => [contentFingerprint(entry.content), entry.id]));
const enriched = facts.map((fact, index) => {
  let time = 0;
  for (const ev of fact.evidence ?? []) {
    for (let seq = Number(ev.seqStart); seq <= Number(ev.seqEnd); seq += 1) time = Math.max(time, timeMap.get(`${ev.sessionId}:${ev.turn}:${seq}`) || 0);
  }
  const id = byFingerprint.get(contentFingerprint(fact.content)) || '';
  return {
    index: index + 1, id, kind: fact.kind, tags: fact.tags ?? [], archived: archivedIds.has(id),
    date: time ? new Date(time + 8 * 3600_000).toISOString().slice(0, 10) : '', content: fact.content, summary: fact.summary,
  };
});
const byKind = new Map();
for (const item of enriched) {
  if (!item.id) continue;
  if (!byKind.has(item.kind)) byKind.set(item.kind, []);
  byKind.get(item.kind).push(item);
}
const seeds = [];
const perKindTarget = { profile: 12, preference: 12, goal: 8, relationship: 9, decision: 9, project: 9, important_event: 9, boundary: 9, emotion_shift: 9, shared_memory: 9, interaction_style: 10 };
for (const [kind, target] of Object.entries(perKindTarget)) {
  const list = byKind.get(kind) ?? [];
  if (list.length === 0) continue;
  const n = Math.min(target, list.length);
  for (let i = 0; i < n; i += 1) {
    const index = Math.min(list.length - 1, Math.round(i * (list.length - 1) / Math.max(1, n - 1)));
    seeds.push(list[index]);
  }
}
// 确保一定数量的归档种子进入候选
const archivedSeeds = seeds.filter((item) => item.archived);
if (archivedSeeds.length < 6) {
  for (const item of [...archived, ...active]) {
    if (seeds.length >= 130) break;
    const fact = enriched.find((candidate) => candidate.id === item.id);
    if (fact && !seeds.includes(fact)) seeds.push(fact);
  }
}
const seedIds = new Set(seeds.map((item) => item.id));
const prompt = [
  `请基于以下 ${seeds.length} 条候选记忆，生成 100 条用于评估中文记忆检索的自然用户查询。`,
  '要求：',
  '- 覆盖个人经历、性格/价值观、偏好、情感关系、日常生活、学习、兴趣爱好、长期项目、边界、共同回忆等主题；不要集中在绘画/软件操作。',
  '- 场景分布：60 条普通主题查询、10 条模糊/省略查询、8 条跨会话关联查询（必须用 2 个预期 ID）、8 条共同回忆/情绪/关系查询、8 条历史状态查询、6 条归档记忆查询、6 条无相关记忆查询（expectedFactIds 为空）。',
  '- 查询要像用户真实说话，可自然的指代、缩写、转述；不要机械复制整条事实，不要提“事实编号/ID”。',
  '- expectedFactIds 只能从下面列出的 ID 中选择；普通/模糊/情绪/历史用 1 个 ID，跨会话用 2 个 ID，归档场景选 archived=true 的 ID，无相关为 []。',
  '- 历史状态查询要使用“以前/那时/曾经”或结合日期表达，不要把历史状态问成当前事实。',
  '- 只输出 JSON 数组，每项：{"topic":"主题","scenario":"ordinary|ambiguous|cross_session|shared_memory|emotion|historical_state|archived|no_relevant","query":"自然中文查询","expectedFactIds":["mem-..."]}。',
  '',
  '## 候选记忆（ID | kind | archived | date | tags | summary | content）',
  ...seeds.map((item) => `- ${item.id} | ${item.kind} | archived=${item.archived} | ${item.date || '未知'} | ${item.tags.join(',')} | ${item.summary} | ${item.content}`),
].join('\n');
console.log(JSON.stringify({ seeds: seeds.length, archivedSeeds: seeds.filter((item) => item.archived).length, promptChars: prompt.length }, null, 2));
const llm = createAccountLlm({ model: ACCOUNT_MODEL, timeoutMs: 600000 });
let lastError;
let rows = null;
for (let attempt = 1; attempt <= 3; attempt += 1) {
  try {
    const result = await llm.call({
      system: '你是记忆检索评测集设计助手。严格遵守用户给出的 ID 约束，只输出 JSON 数组。',
      prompt: attempt === 1 ? prompt : `${prompt}\n\n上次输出不合法或数量不足。请确保输出合法 JSON 数组、恰好 100 条、expectedFactIds 全部在候选 ID 中。`,
      maxTokens: 16000, effort: 'off',
    });
    const text = String(result.text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = text.indexOf('['), end = text.lastIndexOf(']');
    const parsed = JSON.parse(text.slice(start, end + 1));
    if (Array.isArray(parsed)) { rows = parsed; break; }
  } catch (error) { lastError = error; }
}
if (!rows) throw lastError || new Error('query generation failed');
const valid = rows.map((row, index) => ({
  id: `Q${String(index + 1).padStart(3, '0')}`,
  topic: String(row.topic ?? ''), scenario: String(row.scenario ?? 'ordinary'), query: String(row.query ?? '').trim(),
  expectedFactIds: [...new Set(Array.isArray(row.expectedFactIds) ? row.expectedFactIds.filter((id) => seedIds.has(id)) : [])],
})).filter((row) => row.query && (row.scenario === 'no_relevant' || row.expectedFactIds.length > 0));
// 若模型输出少于 90 条，用确定性补充：每个种子一条“关于……你还记得什么？”查询，避免测试集不足 80。
if (valid.length < 90) {
  for (const item of seeds) {
    if (valid.length >= 100) break;
    if (valid.some((row) => row.expectedFactIds.includes(item.id))) continue;
    valid.push({ id: `Q${String(valid.length + 1).padStart(3, '0')}`, topic: item.kind, scenario: item.archived ? 'archived' : 'ordinary', query: `关于“${item.summary}”，你还记得什么？`, expectedFactIds: [item.id] });
  }
}
// 确保无相关查询至少有 4 条；若模型没给，补通用跨域查询。
const noRel = valid.filter((row) => row.scenario === 'no_relevant').length;
if (noRel < 6) {
  const extras = ['量子色动力学里胶子的自旋是怎么描述的？', '中世纪威尼斯金币的成色变化有哪些资料？', '火星探测器太阳能板热循环寿命怎么评估？', '十七世纪荷兰静物画的颜料层分析方法有哪些？', '深空通信中延迟容忍网络的路由协议有哪些？', '古代玛雅历法与农业周期的关系有哪些研究？'];
  for (let i = noRel; i < 6; i += 1) {
    valid.push({ id: `Q${String(valid.length + 1).padStart(3, '0')}`, topic: 'no_relevant', scenario: 'no_relevant', query: extras[i] ?? extras[0], expectedFactIds: [] });
  }
}
await fs.promises.mkdir(path.dirname(OUT), { recursive: true });
await fs.promises.writeFile(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), seeds: seeds.length, total: valid.length, items: valid }, null, 2));
const counts = {};
for (const row of valid) counts[row.scenario] = (counts[row.scenario] ?? 0) + 1;
console.log(JSON.stringify({ out: OUT, total: valid.length, counts, seedIds: seeds.length }, null, 2));
