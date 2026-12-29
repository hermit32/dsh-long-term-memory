/**
 * v2.2 检索效果对照评测（可重复执行）。
 *
 * 对比：
 *   baseline = 2.1.2 的检索路径（summary 小节 + 活跃记忆 + 回忆录，topK 6 / 2000 tokens / 4000 B）
 *   current  = 2.2.0 统一检索（摘要 + 活跃 + 冷库 + 回忆录 + 核心 + 关联链，30 候选 / 12 注入 / 6000 tokens）
 *
 * 用法：
 *   node scripts/eval-retrieval.mjs            # 打印表格
 *   node scripts/eval-retrieval.mjs --json     # 输出 JSON（供报告/回归使用）
 *
 * 语料与用例均为匿名化人工构造，不含真实私人记忆。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRetrievalInjection } from '../lib/retrieval.js';
import { searchUnified } from '../lib/unified.js';
import { tokenize } from '../lib/search.js';
import { buildCorpus, EVAL_CASES } from '../test/recall-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
void HERE;

const BASELINE_OPTIONS = Object.freeze({ maxBytes: 4000, maxTokens: 2000, topK: 6, minScore: 2 });
const CURRENT_OPTIONS = Object.freeze({
  minScore: 2, candidatesMax: 30, injectMax: 12, relatedDepth: 2,
  historyBoost: 1.6, maxBytes: 24000, maxTokens: 6000,
});

function runBaseline(corpus, testCase) {
  const started = process.hrtime.bigint();
  const built = buildRetrievalInjection({
    queryText: testCase.query,
    summaryText: corpus.summaryText,
    entries: corpus.entries,
    memoir: corpus.memoir,
    memoirEnabled: true,
    ...BASELINE_OPTIONS,
  });
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  return {
    ids: [...(built.entryIds ?? []), ...(built.memoirIds ?? [])],
    sections: (built.sections ?? []).length,
    bytes: built.bytes ?? 0,
    tokens: built.tokens ?? 0,
    empty: !built.text,
    durationMs,
  };
}

function runCurrent(corpus, testCase) {
  const started = process.hrtime.bigint();
  const result = searchUnified({
    query: {
      primary: testCase.query,
      tokens: tokenize(testCase.query),
      contextTokens: [],
      historyIntent: /还记得|上次|以前|之前|那次|当时|跨年|小时候|高三|打工|后来/.test(testCase.query),
      hints: undefined,
    },
    corpus,
    options: CURRENT_OPTIONS,
  });
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  return {
    ids: result.items.map((item) => item.id),
    sources: result.items.map((item) => item.source),
    bytes: result.render.bytes,
    tokens: result.render.tokens,
    empty: !result.render.text,
    durationMs,
  };
}

function score(run, expected) {
  const ids = new Set(run.ids);
  const hits = expected.filter((id) => ids.has(id));
  const falsePositives = [...ids].filter((id) => !expected.includes(id));
  return {
    hit: hits.length,
    expected: expected.length,
    falsePositives: falsePositives.length,
    emptyOk: expected.length === 0 ? (run.empty ? 1 : 0) : null,
  };
}

export function evaluate() {
  const corpus = buildCorpus();
  const rows = EVAL_CASES.map((testCase) => {
    const baseline = runBaseline(corpus, testCase);
    const current = runCurrent(corpus, testCase);
    return {
      id: testCase.id,
      query: testCase.query,
      kind: testCase.kind,
      expect: testCase.expect,
      baseline: { ...baseline, ...score(baseline, testCase.expect) },
      current: { ...current, ...score(current, testCase.expect) },
    };
  });

  const totalExpected = rows.reduce((sum, row) => sum + row.expect.length, 0);
  const summarize = (key) => {
    const hits = rows.reduce((sum, row) => sum + row[key].hit, 0);
    const fp = rows.reduce((sum, row) => sum + row[key].falsePositives, 0);
    const tokens = rows.reduce((sum, row) => sum + (row[key].tokens ?? 0), 0);
    const bytes = rows.reduce((sum, row) => sum + (row[key].bytes ?? 0), 0);
    const ms = rows.reduce((sum, row) => sum + (row[key].durationMs ?? 0), 0);
    const emptyCases = rows.filter((row) => row.expect.length === 0);
    const emptyOk = emptyCases.reduce((sum, row) => sum + (row[key].empty ? 1 : 0), 0);
    return {
      hits,
      recall: totalExpected > 0 ? Number((hits / totalExpected).toFixed(4)) : 0,
      falsePositives: fp,
      avgTokens: Number((tokens / rows.length).toFixed(1)),
      avgBytes: Number((bytes / rows.length).toFixed(1)),
      avgMs: Number((ms / rows.length).toFixed(2)),
      emptyCases: emptyCases.length,
      emptyCorrect: emptyOk,
    };
  };

  return {
    cases: rows.length,
    totalExpected,
    baseline: summarize('baseline'),
    current: summarize('current'),
    rows,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = evaluate();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`# 检索评测（${result.cases} 组用例 / 预期命中 ${result.totalExpected} 条）\n`);
    console.log('| 用例 | 查询 | 类型 | 2.1.2 命中 | 2.2.0 命中 | 2.1.2 误召回 | 2.2.0 误召回 | 2.2.0 token |');
    console.log('|---|---|---|---:|---:|---:|---:|---:|');
    for (const row of result.rows) {
      console.log(`| ${row.id} | ${row.query} | ${row.kind} | ${row.baseline.hit}/${row.expect.length} | ${row.current.hit}/${row.expect.length} | ${row.baseline.falsePositives} | ${row.current.falsePositives} | ${row.current.tokens} |`);
    }
    const fmt = (label, s) => `${label}: 命中 ${s.hits}/${result.totalExpected}（recall ${(s.recall * 100).toFixed(1)}%），误召回 ${s.falsePositives} 条，平均 ${s.avgTokens} tokens / ${s.avgBytes} B / ${s.avgMs} ms，空结果用例正确 ${s.emptyCorrect}/${s.emptyCases}`;
    console.log('');
    console.log(fmt('2.1.2 baseline', result.baseline));
    console.log(fmt('2.2.0 current ', result.current));
    console.log('\n未命中明细：');
    for (const row of result.rows) {
      const missB = row.expect.filter((id) => !row.baseline.ids.includes(id));
      const missC = row.expect.filter((id) => !row.current.ids.includes(id));
      if (missB.length === 0 && missC.length === 0 && row.current.falsePositives === 0) continue;
      console.log(`- ${row.id}「${row.query}」 2.1.2 未命中 ${missB.length ? missB.join(',') : '无'}｜2.2.0 未命中 ${missC.length ? missC.join(',') : '无'}｜2.2.0 误召回 ${row.current.ids.filter((id) => !row.expect.includes(id)).join(',') || '无'}`);
    }
  }
}
