#!/usr/bin/env node
/**
 * 比较独立重建目录与生产旧记忆快照；只读，不修改任何记忆目录。
 * 用法：node scripts/compare-rebuild.mjs <rebuild-out-dir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../lib/store.js';
import { FloatingCore } from '../lib/core.js';
import { MemoirStore } from '../lib/memoir.js';
import { byteLength, estimateTokens } from '../lib/text.js';
import { coverageOf } from '../lib/taxonomy.js';
import { sha256 } from '../lib/rebuild-core.js';

async function loadSnapshot(memoryDir) {
  const store = new MemoryStore({ memoryDir, now: () => new Date() });
  await store.init();
  const active = await store.listActive();
  const archived = await store.listArchived();
  const summary = await store.readSummary();
  const core = new FloatingCore({ memoryDir });
  await core.init();
  const memoir = new MemoirStore({ memoryDir });
  await memoir.init();
  return {
    active, archived, summary, core: core.list(), memoir: await memoir.list(),
    summaryBytes: byteLength(summary), summaryTokens: estimateTokens(summary),
  };
}

function summarize(snapshot) {
  const all = [...snapshot.active, ...snapshot.archived];
  const categories = new Set(all.map((entry) => entry.category).filter(Boolean));
  const taxonomy = coverageOf(all);
  const contentHashes = all.map((entry) => sha256(entry.content));
  const duplicate = contentHashes.length - new Set(contentHashes).size;
  return {
    active: snapshot.active.length,
    archived: snapshot.archived.length,
    shortTermTotal: all.length,
    evidenceBacked: all.filter((entry) => Array.isArray(entry.evidence) && entry.evidence.length > 0).length,
    summaryBytes: snapshot.summaryBytes,
    summaryTokens: snapshot.summaryTokens,
    core: snapshot.core.length,
    memoir: snapshot.memoir.length,
    categoriesUsed: categories.size,
    taxonomyFilled: Object.values(taxonomy.counts).filter((count) => count > 0).length,
    taxonomyMissing: taxonomy.missing.length,
    duplicateContent: duplicate,
    averageContentChars: all.length
      ? Math.round(all.reduce((sum, entry) => sum + String(entry.content ?? '').length, 0) / all.length)
      : 0,
  };
}

async function main() {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('用法: node scripts/compare-rebuild.mjs <rebuild-out-dir>');
  const out = path.resolve(outDir);
  const oldSnapshot = path.join(out, 'old-snapshot');
  const newMemory = path.join(out, 'memory');
  if (!fs.existsSync(oldSnapshot)) throw new Error('缺少 old-snapshot；请先完成一次重建以生成旧记忆快照');
  if (!fs.existsSync(newMemory)) throw new Error('缺少 memory；请先完成重建');
  const oldMem = summarize(await loadSnapshot(oldSnapshot));
  const newMem = summarize(await loadSnapshot(newMemory));
  const state = JSON.parse(fs.readFileSync(path.join(out, 'rebuild-state.json'), 'utf8'));
  const reportData = JSON.parse(fs.readFileSync(path.join(out, 'reports', 'report-data.json'), 'utf8'));
  const retrievalFile = JSON.parse(fs.readFileSync(path.join(out, 'reports', 'retrieval-tests.json'), 'utf8'));
  const retrieval = retrievalFile.summary;
  const allLayerRetrieval = retrievalFile.allLayerSummary ?? null;
  const comparison = {
    generatedAt: new Date().toISOString(),
    old: oldMem,
    new: newMem,
    delta: {
      active: newMem.active - oldMem.active,
      archived: newMem.archived - oldMem.archived,
      shortTermTotal: newMem.shortTermTotal - oldMem.shortTermTotal,
      evidenceBacked: newMem.evidenceBacked - oldMem.evidenceBacked,
      summaryTokens: newMem.summaryTokens - oldMem.summaryTokens,
      core: newMem.core - oldMem.core,
      memoir: newMem.memoir - oldMem.memoir,
      categoriesUsed: newMem.categoriesUsed - oldMem.categoriesUsed,
    },
    retrieval,
    allLayerRetrieval,
    coverage: state.coverage,
    usage: state.usage,
  };
  await fs.promises.mkdir(path.join(out, 'reports'), { recursive: true });
  await fs.promises.writeFile(path.join(out, 'reports', 'quality-comparison.json'), `${JSON.stringify(comparison, null, 2)}\n`);
  const lines = [
    '# 新旧记忆质量对比（自动指标）',
    '',
    '| 指标 | 旧记忆 | 新记忆 | 变化 |',
    '|---|---:|---:|---:|',
    `| 活跃短期记忆 | ${oldMem.active} | ${newMem.active} | ${comparison.delta.active >= 0 ? '+' : ''}${comparison.delta.active} |`,
    `| 归档短期记忆 | ${oldMem.archived} | ${newMem.archived} | ${comparison.delta.archived >= 0 ? '+' : ''}${comparison.delta.archived} |`,
    `| 短期记忆总量（活动+归档） | ${oldMem.shortTermTotal} | ${newMem.shortTermTotal} | ${comparison.delta.shortTermTotal >= 0 ? '+' : ''}${comparison.delta.shortTermTotal} |`,
    `| 有证据来源的短期记忆 | ${oldMem.evidenceBacked} | ${newMem.evidenceBacked} | ${comparison.delta.evidenceBacked >= 0 ? '+' : ''}${comparison.delta.evidenceBacked} |`,
    `| 长期摘要 Token（估算） | ${oldMem.summaryTokens} | ${newMem.summaryTokens} | ${comparison.delta.summaryTokens >= 0 ? '+' : ''}${comparison.delta.summaryTokens} |`,
    `| 长期摘要字节 | ${oldMem.summaryBytes} | ${newMem.summaryBytes} | — |`,
    `| 浮动核心 | ${oldMem.core} | ${newMem.core} | ${comparison.delta.core >= 0 ? '+' : ''}${comparison.delta.core} |`,
    `| 共同回忆录 | ${oldMem.memoir} | ${newMem.memoir} | ${comparison.delta.memoir >= 0 ? '+' : ''}${comparison.delta.memoir} |`,
    `| 使用分类数 | ${oldMem.categoriesUsed} | ${newMem.categoriesUsed} | ${comparison.delta.categoriesUsed >= 0 ? '+' : ''}${comparison.delta.categoriesUsed} |`,
    `| 分类覆盖（已填/总） | ${oldMem.taxonomyFilled} / ${23 - oldMem.taxonomyMissing} | ${newMem.taxonomyFilled} / ${23 - newMem.taxonomyMissing} | — |`,
    `| 完全重复正文 | ${oldMem.duplicateContent} | ${newMem.duplicateContent} | — |`,
    '',
    `自动检索测试（活跃层）：${retrieval.queries} 条查询；旧命中率 ${retrieval.oldHitRate}%，新命中率 ${retrieval.newHitRate}%。`,
    allLayerRetrieval ? `全层检索测试（活动+归档）：旧命中率 ${allLayerRetrieval.oldAllHitRate}%，新命中率 ${allLayerRetrieval.newAllHitRate}%。` : null,
    `重建覆盖率：${JSON.stringify(state.coverage)}；实际 Token 用量：${state.usage.totalTokens}（输入 ${state.usage.inputTokens}，输出 ${state.usage.outputTokens}，缓存读取 ${state.usage.cacheReadTokens}）。`,
    '',
    '## 容量建议',
    `- 新活跃记忆 ${newMem.active} 条；当前 maxActiveMemories=500，建议至少保留 ${Math.max(500, Math.ceil(newMem.active * 1.25 / 50) * 50)} 条容量。`,
    `- 新长期摘要约 ${newMem.summaryBytes} B / ${newMem.summaryTokens} tokens；当前快照总预算为 0（不限额），建议继续保持生产快照不限额或按实际模型窗口设置保护性预算。`,
    `- 新浮动核心 ${newMem.core} 条（上限 10）、共同回忆录 ${newMem.memoir} 条（上限 400）；当前条数仍有充足余量。`,
    '- 语义索引按新记忆重新构建；容量建议以实际索引文件与向量条数为准（见重建报告）。',
  ];
  await fs.promises.writeFile(path.join(out, 'reports', 'quality-comparison.md'), `${lines.join('\n')}\n`);
  console.log(JSON.stringify(comparison, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => { console.error(String(error?.stack ?? error)); process.exitCode = 1; });
}
