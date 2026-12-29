/**
 * 长期综合的容量规划与异常缩减保护。
 *
 * 这里只做纯计算，不读写存储。原则：
 * - 当前长期记忆与本次新增材料优先完整进入输入；
 * - 只有模型明确报告的上下文窗口才作为超限边界，不按固定字数/条数切输入；
 * - 输出预算随当前摘要和新增材料动态计算，并给重写留余量；
 * - 上下文不够时宁可显式失败并保留旧版，也不静默截断摘要或输出。
 * @module dsh-memory-feiyu/long-term
 */
import { byteLength, estimateTokens } from './text.js';

/** 模型上下文安全余量：5%，限制在 256–8192 tokens，吸收估算误差。 */
export function longTermSafetyTokens(contextWindowTokens) {
  return Math.min(8192, Math.max(256, Math.floor(contextWindowTokens * 0.05)));
}

/** 动态输出目标：足够重写当前摘要并接住新增内容，不代表必须写满。 */
export function longTermOutputTarget(input = {}) {
  const currentTokens = Math.max(0, Number(input.currentTokens) || 0);
  const addedTokens = Math.max(0, Number(input.addedTokens) || 0);
  const desired = Math.max(2048, Math.ceil((currentTokens + addedTokens) * 1.25) + 1024);
  // 保证至少能把当前摘要和新增信息原样重写一遍；低于此值不发起调用，避免必然截断。
  const required = Math.max(512, currentTokens + addedTokens + 256);
  return { desired, required };
}

/**
 * 规划一次长期综合请求。
 *
 * @param {{
 *   systemText: string,
 *   render: (catalogRows: string[], omittedCatalogEntries: number) => string,
 *   catalogRows?: string[],
 *   currentText?: string,
 *   addedText?: string,
 *   contextWindowTokens?: number|null,
 * }} input
 */
export function planLongTermRequest(input = {}) {
  const rows = Array.isArray(input.catalogRows) ? input.catalogRows.map(String) : [];
  if (typeof input.render !== 'function') throw new TypeError('planLongTermRequest: render 必填');
  const systemTokens = estimateTokens(input.systemText ?? '');
  const currentTokens = estimateTokens(input.currentText ?? '');
  const addedTokens = estimateTokens(input.addedText ?? '');
  const { desired, required } = longTermOutputTarget({ currentTokens, addedTokens });
  const contextWindowTokens = Number.isFinite(Number(input.contextWindowTokens)) && Number(input.contextWindowTokens) > 0
    ? Math.floor(Number(input.contextWindowTokens))
    : null;

  // 路由没有公布上下文窗口时，不臆造静态上限；由模型提供方执行自身上下文限制。
  if (contextWindowTokens === null) {
    const text = input.render(rows, 0);
    const inputTokens = estimateTokens(text);
    return {
      text,
      inputTokens,
      bytes: byteLength(text),
      outputTokens: desired,
      contextWindowTokens: null,
      safetyTokens: 0,
      contextLimited: false,
      catalogEntriesShown: rows.length,
      omittedCatalogEntries: 0,
      currentTokens,
      addedTokens,
    };
  }

  const safetyTokens = longTermSafetyTokens(contextWindowTokens);
  const promptBudget = contextWindowTokens - safetyTokens - systemTokens;
  if (promptBudget <= 0) {
    const error = new Error('长期综合：模型上下文窗口不足以容纳系统提示，已保留原摘要');
    error.code = 'LONG_TERM_CONTEXT_EXCEEDED';
    error.details = { contextWindowTokens, systemTokens, safetyTokens, promptBudget };
    throw error;
  }

  const fullText = input.render(rows, 0);
  const fullTokens = estimateTokens(fullText);
  if (fullTokens + desired <= promptBudget) {
    return {
      text: fullText,
      inputTokens: fullTokens,
      bytes: byteLength(fullText),
      outputTokens: desired,
      contextWindowTokens,
      safetyTokens,
      contextLimited: false,
      catalogEntriesShown: rows.length,
      omittedCatalogEntries: 0,
      currentTokens,
      addedTokens,
    };
  }

  // 原材料 + 动态输出目标放不下时，先缩减可选的短期目录；当前摘要与新增材料不截断。
  const emptyText = input.render([], rows.length);
  const emptyTokens = estimateTokens(emptyText);
  const maxOutputTokens = promptBudget - emptyTokens;
  if (maxOutputTokens < required) {
    const error = new Error(
      `长期综合：当前长期记忆与新增材料需要约 ${emptyTokens} input tokens，重写至少需要 ${required} output tokens，`
      + `超过模型上下文（${contextWindowTokens} tokens，安全余量 ${safetyTokens}），已保留原摘要`,
    );
    error.code = 'LONG_TERM_CONTEXT_EXCEEDED';
    error.details = {
      contextWindowTokens,
      systemTokens,
      safetyTokens,
      promptBudget,
      currentTokens,
      addedTokens,
      requiredOutputTokens: required,
      desiredOutputTokens: desired,
      baseInputTokens: emptyTokens,
    };
    throw error;
  }

  const targetOutputTokens = Math.min(desired, maxOutputTokens);
  const catalogBudget = Math.max(0, promptBudget - emptyTokens - targetOutputTokens);
  let selected = 0;
  let usedRowTokens = 0;
  for (const row of rows) {
    const rowTokens = estimateTokens(`${row}\n`);
    if (usedRowTokens + rowTokens > catalogBudget) break;
    usedRowTokens += rowTokens;
    selected += 1;
  }

  let text = input.render(rows.slice(0, selected), rows.length - selected);
  let inputTokens = estimateTokens(text);
  // 估算取整与省略说明长度可能带来极小偏差；必要时退回一整条目录，绝不截断单条。
  while (selected > 0 && inputTokens + required > promptBudget) {
    selected -= 1;
    text = input.render(rows.slice(0, selected), rows.length - selected);
    inputTokens = estimateTokens(text);
  }
  if (inputTokens + required > promptBudget) {
    const error = new Error('长期综合：上下文余量不足，无法同时完整读入当前摘要并安全重写，已保留原摘要');
    error.code = 'LONG_TERM_CONTEXT_EXCEEDED';
    error.details = { contextWindowTokens, systemTokens, safetyTokens, promptBudget, inputTokens, requiredOutputTokens: required };
    throw error;
  }

  return {
    text,
    inputTokens,
    bytes: byteLength(text),
    outputTokens: Math.min(desired, promptBudget - inputTokens),
    contextWindowTokens,
    safetyTokens,
    contextLimited: true,
    catalogEntriesShown: selected,
    omittedCatalogEntries: rows.length - selected,
    currentTokens,
    addedTokens,
  };
}

export const DEFAULT_LONG_TERM_SHRINK_RATIO = 0.7;
export const DEFAULT_LONG_TERM_SHRINK_MIN_OLD_BYTES = 512;
export const DEFAULT_LONG_TERM_SHRINK_MIN_REDUCTION_BYTES = 256;

/**
 * 判断自动综合后的摘要是否异常大幅缩短。
 * 仅对自动覆盖使用；用户明确编辑/删除与手工整理不套用本保护。
 */
export function detectAbnormalLongTermShrink(previousText, nextText, options = {}) {
  const ratioLimit = Number.isFinite(Number(options.minRetentionRatio)) && Number(options.minRetentionRatio) > 0
    ? Number(options.minRetentionRatio)
    : DEFAULT_LONG_TERM_SHRINK_RATIO;
  const minOldBytes = Number.isFinite(Number(options.minOldBytes))
    ? Math.max(0, Number(options.minOldBytes))
    : DEFAULT_LONG_TERM_SHRINK_MIN_OLD_BYTES;
  const minReductionBytes = Number.isFinite(Number(options.minReductionBytes))
    ? Math.max(0, Number(options.minReductionBytes))
    : DEFAULT_LONG_TERM_SHRINK_MIN_REDUCTION_BYTES;
  const previousBytes = byteLength(previousText);
  const nextBytes = byteLength(nextText);
  const reductionBytes = Math.max(0, previousBytes - nextBytes);
  const ratio = previousBytes > 0 ? nextBytes / previousBytes : 1;
  const abnormal = previousBytes >= minOldBytes
    && reductionBytes >= minReductionBytes
    && ratio < ratioLimit;
  return {
    abnormal,
    previousBytes,
    nextBytes,
    reductionBytes,
    ratio: Math.round(ratio * 10000) / 10000,
    minRetentionRatio: ratioLimit,
  };
}
