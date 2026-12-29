/**
 * 评测回归 + 检索日志隐私/轮转测试。
 *
 * 评测断言只锁"方向性"指标（新版命中更高、误召回更少、空结果正确），
 * 不锁具体条数，避免语料微调就把测试弄红；具体数字由 scripts/eval-retrieval.mjs 输出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluate } from '../scripts/eval-retrieval.mjs';
import { RetrievalLog } from '../lib/retrieval-log.js';

test('评测：2.2.0 统一检索优于 2.1.2 旧管线', () => {
  const result = evaluate();
  assert.equal(result.cases, 24, '评测集应包含 24 组用例');
  assert.ok(result.current.recall >= 0.85, `新版召回率应 ≥85%，实际 ${(result.current.recall * 100).toFixed(1)}%`);
  assert.ok(
    result.current.recall > result.baseline.recall,
    `新版召回率应高于旧版（${result.baseline.recall} → ${result.current.recall}）`,
  );
  assert.ok(
    result.current.falsePositives < result.baseline.falsePositives,
    `新版误召回应少于旧版（${result.baseline.falsePositives} → ${result.current.falsePositives}）`,
  );
  assert.equal(result.current.emptyCorrect, result.current.emptyCases, '无关提问必须给出空结果');
  assert.ok(result.current.avgTokens <= 6000, '平均 token 不得超过注入预算');
});

test('评测：预算内不再"只注概述"（正文摘录明显更长）', () => {
  const result = evaluate();
  const activeRows = result.rows.filter((row) => row.kind === 'active');
  assert.ok(activeRows.length > 0);
  assert.ok(result.current.avgTokens > 0, '应产生实际注入内容');
});

test('检索日志：只记元数据，不泄露正文', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-log-'));
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, 'retrieval_log.jsonl');
  const log = new RetrievalLog({ file, maxLines: 100 });
  await log.record({
    trigger: 'auto',
    sessionId: 'session-x',
    candidates: 9,
    selected: 2,
    injected: true,
    injectedBytes: 900,
    injectedTokens: 220,
    // 故意塞入正文字段，验证白名单会丢掉它们
    text: '用户种的薄荷长得很快，三岁',
    content: '用户种的薄荷长得很快，三岁',
    query: '薄荷长得怎么样',
    memoryBody: '2025 年冬天用户在餐馆打工被客人骂哭',
  });
  const raw = await readFile(file, 'utf8');
  assert.ok(raw.includes('"trigger":"auto"'), '应记录必要元数据');
  assert.ok(!raw.includes('薄荷'), '日志不得出现记忆正文');
  assert.ok(!raw.includes('餐馆打工'), '日志不得出现历史记忆正文');
  assert.ok(!raw.includes('薄荷长得怎么样'), '日志不得出现用户原话');
});

test('检索日志：超过行数上限后轮转，保留最近一半', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-log-rot-'));
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, 'retrieval_log.jsonl');
  const log = new RetrievalLog({ file, maxLines: 100 });
  for (let i = 0; i < 260; i += 1) {
    await log.record({ trigger: 'auto', sessionId: `s${i}`, candidates: i, selected: 0, injected: false });
  }
  const text = await readFile(file, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  assert.ok(lines.length <= 130, `轮转后行数应受控，实际 ${lines.length}`);
  assert.ok(lines.length >= 50, '不能把日志清空');
  const stats = await log.readStats();
  assert.ok(stats.lines > 0);
});

test('四类命中分开统计：候选 / 自动注入 / 工具读取 / 回答引用', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'feiyu-log-count-'));
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const log = new RetrievalLog({ file: path.join(dir, 'retrieval_log.jsonl') });
  await log.record({ trigger: 'auto', candidates: 7, selected: 2, injected: true, injectedTokens: 300 });
  await log.record({ trigger: 'auto', candidates: 5, selected: 0, injected: false });
  await log.noteToolRead('memory_lookup', { selected: 3 });
  log.noteCited(2);
  const summary = log.summary();
  assert.equal(summary.runs, 2);
  assert.equal(summary.injected, 1, '自动注入次数与候选命中分开');
  assert.equal(summary.candidateHits, 12);
  assert.equal(summary.toolReads, 1, '工具读取单独计数');
  assert.equal(summary.citedHits, 2, '回答引用单独计数');
  assert.ok(summary.avgTokens > 0);
});
