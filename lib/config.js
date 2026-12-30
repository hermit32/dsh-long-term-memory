/**
 * 插件配置默认值、预算解析和工作区隔离判断。
 * 纯函数，无 DSH 依赖。
 * @module dsh-memory-feiyu/config
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 插件根目录。默认向量运行环境与模型目录都相对它解析，也可由配置字段覆盖。 */
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_EMBEDDING_RUNTIME_DIR = path.join(PLUGIN_ROOT, 'runtime', 'embedding');
export const DEFAULT_EMBEDDING_MODEL_DIR = path.join(PLUGIN_ROOT, 'models', 'embedding', 'bge-m3-onnx-int8');

/** 所有预算默认值。与任务规格逐项对应。 */
export const DEFAULT_CONFIG = Object.freeze({
  scopeMaxBytes: 12000,
  scopeMaxTokens: 4000,
  maxBytes: 14000,
  globalMaxBytes: 2000,
  consolidateMaxBytes: 36000,
  consolidateMaxTokens: 8192,
  curateMaxBytes: 64000,
  curateMaxTokens: 2000,
  curateEntriesShown: 80,
  keepSummaryVersions: 30,
  rawArchiveMaxBytes: 300000,
  maxActiveMemories: 200,
  injectIndex: true,
  indexMaxBytes: 40960,
  indexMaxTokens: 12000,
  contextBudgetRatio: 0.08,
  contextBudgetHardRatio: 0.1,
  fallbackContextTokens: 8192,
  autoSummary: true,
  // 兼容 1.2.x 的字段；1.3.0 不再用它硬性停止完整快照。
  maxSnapshotsPerSession: 8,
  // 1.3.0：取消累计快照/digest 次数上限；只保留单次容量保护。
  digestMaxBytes: 12000,
  digestMaxTokens: 4000,
  // 以下字段为 1.2.x 配置兼容保留，运行时不再作为累计上限使用。
  digestRecentEntries: 24,
  digestSummaryMaxBytes: 12000,
  digestIntervalTurns: 1,
  maxDigestMessages: 100000,
  digestTotalBytes: 100000000,
  digestTotalTokens: 100000000,
  // 兼容字段：自动同步现在使用章节/条目级增量与明确失效标记，不再因变化条数或有删除而强制整份快照。
  fullSyncChangedEntries: 12,
  fullSyncOnDelete: true,
  // 保留字段仅为兼容既有 cordis 配置；长期综合已改为按当前摘要、新增材料与模型上下文动态规划，
  // 不再用这三个固定字节/token 上限截断输入或输出。
  longTermSynthesisMaxBytes: 64000,
  longTermSynthesisMaxTokens: 16000,
  longTermMaxOutputTokens: 4000,
  longTermMode: 'off',
  curatorBackfill: false,
  curatorEnabled: true,
  curatorThresholdTurns: 20,
  curatorSessionsPerBatch: 8,
  curatorBatchesPerRun: 8,
  curatorTurnsPerSlice: 8,
  curatorMaxBytes: 64000,
  curatorMaxTokens: 12000,
  curatorBatchBytes: 32000,
  curatorBatchTokens: 6000,
  curatorMaxOutputTokens: 2000,
  curatorTimeoutMs: 120000,
  curatorEntriesShown: 80,
  curatorRunsPerHour: 3,
  curatorStartupDelayMs: 15000,
  curatorCooldownMs: 60000,
  curatorDurabilityGate: true,

  /* ---------- v2.0：短期记忆活跃度与有效命中 ---------- */
  // observe：命中只统计、只展示，不参与自动归档；enforce：命中参与活跃度排序与淘汰。
  // 先用 observe 观察真实对话里的"转述漏计/ID 误计"，验证过再切 enforce。
  hitStatsMode: 'observe',
  // 活跃度衰减半衰期（天）：只影响排序/淘汰，不删除任何内容。
  usageHalfLifeDays: 30,
  // 单条记忆每天最多计入多少次有效命中，避免一次长会话自我强化排序。
  usageDailyHitCap: 5,
  // 受保护窗口（小时）：窗口内更新/被引用的条目不会被容量淘汰搬进冷库。
  activityGraceHours: 24,
  // usage 日志压缩阈值（行）；超过后折叠成快照。
  usageCompactAfterLines: 2000,

  /* ---------- v2.0：浮动核心记忆 ---------- */
  coreEnabled: true,
  coreMaxItems: 10,
  coreItemMaxBytes: 600,
  coreMaxBytes: 1600,
  coreMinSources: 2,
  // 与长期记忆的最大 bigram 重合度；超过视为重复，不进入浮动核心。
  coreOverlapThreshold: 0.6,

  /* ---------- v2.0：Dreaming 深度整合 ---------- */
  dreamingEnabled: true,
  dreamingIntervalHours: 24,
  dreamingMinNewMemories: 6,
  // 热度变化触发：有效命中（次数/最后命中时间）变化达到这个条数也会触发一次。
  dreamingHeatThreshold: 3,
  dreamingRunsPerDay: 2,
  dreamingMaxBytes: 48000,
  dreamingMaxTokens: 12000,
  // 初始输出预算：6000 tokens；确认截断后按 12000 / 16000 逐级提升，上限由 dreamingMaxOutputTokensCap 控制。
  dreamingMaxOutputTokens: 6000,
  dreamingMaxOutputTokensCap: 16000,
  // Dreaming 推理强度：off / low / medium / high（默认 low，可独立配置，不写死）。
  dreamingReasoningEffort: 'low',
  // 待处理队列（因核心已满被延后新增）：最多 12 条，连续 3 轮没处理就自动放弃。
  dreamingMaxPendingCore: 12,
  dreamingPendingAttempts: 3,
  dreamingTimeoutMs: 180000,
  dreamingCooldownMs: 300000,
  dreamingStartupDelayMs: 90000,
  dreamingCandidates: 60,

  /* ---------- v2.0：Archive 冷库 ---------- */
  archiveRecallLimit: 20,

  /* ---------- v2.1：后台记忆模型路由 ---------- */
  // 默认留空时使用记忆专用安全默认值 deepseek-account/deepseek-flash/low；
  // 不继承 DSH 全局默认模型或任何会话模型。显式填写时只接受白名单渠道/模型。
  memoryModelProvider: '',
  memoryModel: '',
  memoryReasoningEffort: '',

  /* ---------- v2.1：深度记忆 / 共同回忆录 / 相关性召回 ---------- */
  // 深度记忆总开关；关闭后完全回到 2.0 行为（摘要 + 浮动核心 + 冷库）。
  deepEnabled: true,
  // 每轮结束后的增量深度提取（LLM 不可用时自动降级为规则提取）。
  deepIncrementalEnabled: true,
  deepMinPendingTurns: 3,
  deepTurnsPerCall: 6,
  // 放宽篇幅：深度提取允许大输入与长输出，不为省 token 过度压缩。
  deepMaxBytes: 48000,
  deepMaxTokens: 12000,
  // 单条深度记忆的正文上限（字节）；由 validateDeepOps/applyOps 使用。
  deepMaxContentBytes: 12000,
  deepMaxOutputTokens: 4000,
  deepMaxOutputTokensCap: 12000,
  deepReasoningEffort: 'low',
  deepRunsPerHour: 2,
  deepCooldownMs: 60000,
  deepMaxOpsPerCall: 16,
  deepMaxSessionsPerRun: 6,
  deepTimeoutMs: 180000,
  // 会话扫描的最小间隔（毫秒）：计数没到阈值时也定期补扫，避免漏掉别的会话。
  deepPendingScanMs: 900000,
  // 周期性深度整合（跨会话关联 / 去重 / 合并 / 纠错 / 历史变化追踪）。
  // 2.4.2：改为按真实新增条数分批（deepConsolidationBatchSize）；IntervalHours/MinEntries 仅作兼容保留，已停用。
  deepConsolidationEnabled: true,
  deepConsolidationIntervalHours: 72,
  deepConsolidationMinEntries: 12,
  deepConsolidationRunsPerDay: 2,
  deepConsolidationBatchSize: 15,
  deepConsolidationCandidateMax: 20,
  deepConsolidationInputMaxBytes: 24000,
  // 近期状态类记忆的默认时效（小时）：到期标记失效而不删除。
  deepTransientTtlHours: 720,
  // 共同回忆录
  deepMemoirEnabled: true,
  deepMemoirMinSignals: 2,
  memoirEnabled: true,
  memoirMaxItems: 400,
  memoirItemMaxBytes: 2400,
  // 相关性召回注入：只注入与当前对话相关的片段，避免每次全量注入。
  retrievalEnabled: true,
  // v2.2：字节与 token 预算匹配（1 token ≈ 4 B），避免沿用 4000 B 导致提前截断。
  retrievalMaxBytes: 24000,
  retrievalMaxTokens: 6000,
  retrievalTopK: 6,
  retrievalMinScore: 2,
  retrievalMaxQueryChars: 2400,

  /* ---------- v2.2：统一记忆检索与每轮主动召回 ---------- */
  // 统一检索：一次最多评估的候选条数（上限，不是强制填满）。
  retrievalCandidatesMax: 30,
  // 最终注入条数上限。
  retrievalInjectMax: 12,
  // 参考最近多少轮对话理解指代与话题延续（用户为主、助手为辅）。
  retrievalContextTurns: 6,
  // 关联记忆（related 链）追溯深度上限。
  retrievalRelatedDepth: 2,
  // 历史意图（还记得/上次/以前…）时，冷库与回忆录的得分倍率。
  retrievalHistoryBoost: 1.6,
  // 单轮最多执行几次检索（同一 pre-step 重复调用不再计入）。
  retrievalMaxPerTurn: 2,
  // 检索元数据日志：只记元数据，不记正文；超过行数后轮转。
  retrievalLogEnabled: true,
  retrievalLogMaxLines: 2000,
  /* ---------- 2C-3：模型辅助检索接线（默认关闭，关闭时保持 2.3.2 原有行为） ---------- */
  assistedEnabled: false,
  assistedShadow: false,
  assistedTriggerMode: 'heuristic',
  // 辅助检索独立于正式后台路由；正式 Curator/Dreaming/深度记忆仍固定走账号渠道。
  assistedProvider: 'deepseek-official',
  assistedModel: 'deepseek-flash',
  assistedReasoningEffort: 'off',
  assistedPoolMax: 12,
  assistedMaxSelect: 12,
  assistedMaxOutputTokens: 1024,
  assistedTimeoutMs: 5000,
  assistedMaxConcurrent: 1,
  assistedBreakerThreshold: 3,
  assistedBreakerCooldownMs: 300000,
  assistedContextEnabled: true,
  assistedContextChars: 400,
  // 2C-4：独立历史重建目录（空 = 未配置）；只读 status 文件供设置页展示
  historyRebuildDir: '',
  // v2.3.0：本地语义检索（默认关闭；生产由 profile 打开）
  embeddingEnabled: false,
  embeddingKeepAlive: false,
  embeddingThreads: 4,
  embeddingIdleSeconds: 900,
  embeddingColdTimeoutMs: 30000,
  embeddingWarmTimeoutMs: 8000,
  embeddingQueueMax: 8,
  embeddingMaxFailures: 3,
  embeddingBreakerMs: 600000,
  embeddingBatchSize: 16,
  embeddingMinSim: 0.3,
  embeddingTopK: 30,
  embeddingVectorOnlyMin: 0.62,
  embeddingDim: 1024,
  embeddingModelTag: 'bge-m3-onnx-int8',
  embeddingModelVersion: 'v1',
  embeddingPython: process.env.DSH_MEMORY_EMBEDDING_PYTHON
    || path.join(DEFAULT_EMBEDDING_RUNTIME_DIR, 'python', 'python.exe'),
  embeddingWorker: process.env.DSH_MEMORY_EMBEDDING_WORKER
    || path.join(DEFAULT_EMBEDDING_RUNTIME_DIR, 'worker', 'embed_worker.py'),
  embeddingModelDir: process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR || DEFAULT_EMBEDDING_MODEL_DIR,
  // 已删除/已遗忘内容的近似判定阈值（bigram sketch 重合度）；后续可换成 Embedding。
  forgetSimilarityThreshold: 0.55,
});

const POSITIVE_INT_KEYS = [
  'consolidateMaxBytes',
  'consolidateMaxTokens',
  'curateMaxBytes',
  'curateMaxTokens',
  'curateEntriesShown',
  'keepSummaryVersions',
  'rawArchiveMaxBytes',
  'maxActiveMemories',
  'fallbackContextTokens',
  'maxSnapshotsPerSession',
  'digestMaxBytes',
  'digestMaxTokens',
  'digestRecentEntries',
  'digestSummaryMaxBytes',
  'digestIntervalTurns',
  'maxDigestMessages',
  'digestTotalBytes',
  'digestTotalTokens',
  'fullSyncChangedEntries',
  'longTermSynthesisMaxBytes',
  'longTermSynthesisMaxTokens',
  'longTermMaxOutputTokens',
  'curatorThresholdTurns',
  'curatorSessionsPerBatch',
  'curatorBatchesPerRun',
  'curatorTurnsPerSlice',
  'curatorMaxBytes',
  'curatorMaxTokens',
  'curatorBatchBytes',
  'curatorBatchTokens',
  'curatorMaxOutputTokens',
  'curatorTimeoutMs',
  'curatorEntriesShown',
  'curatorRunsPerHour',
  // v2.0
  'usageHalfLifeDays',
  'usageDailyHitCap',
  'usageCompactAfterLines',
  'coreMaxItems',
  'coreItemMaxBytes',
  'coreMinSources',
  'dreamingIntervalHours',
  'dreamingMinNewMemories',
  'dreamingHeatThreshold',
  'dreamingRunsPerDay',
  'dreamingMaxBytes',
  'dreamingMaxTokens',
  'dreamingMaxOutputTokens',
  'dreamingMaxOutputTokensCap',
  'dreamingMaxPendingCore',
  'dreamingPendingAttempts',
  'dreamingTimeoutMs',
  'dreamingCandidates',
  'archiveRecallLimit',
  // v2.1
  'deepMinPendingTurns',
  'deepTurnsPerCall',
  'deepMaxBytes',
  'deepMaxTokens',
  'deepMaxContentBytes',
  'deepMaxOutputTokens',
  'deepMaxOutputTokensCap',
  'deepRunsPerHour',
  'deepMaxOpsPerCall',
  'deepMaxSessionsPerRun',
  'deepTimeoutMs',
  'deepPendingScanMs',
  'deepConsolidationIntervalHours',
  'deepConsolidationMinEntries',
  'deepConsolidationRunsPerDay',
  'deepConsolidationBatchSize',
  'deepConsolidationCandidateMax',
  'deepConsolidationInputMaxBytes',
  'deepTransientTtlHours',
  'deepMemoirMinSignals',
  'memoirMaxItems',
  'memoirItemMaxBytes',
  'retrievalTopK',
  'retrievalMinScore',
  // v2.2
  'retrievalCandidatesMax',
  'retrievalInjectMax',
  'retrievalContextTurns',
  'retrievalMaxPerTurn',
  'retrievalLogMaxLines',
  // v2.3.0（只列数值键；布尔键不进正整数校验）
  'embeddingThreads', 'embeddingIdleSeconds', 'embeddingColdTimeoutMs', 'embeddingWarmTimeoutMs',
  'embeddingQueueMax', 'embeddingMaxFailures', 'embeddingBreakerMs', 'embeddingBatchSize',
  'embeddingTopK', 'embeddingDim',
  // 2C-3/2C-4
  'assistedPoolMax', 'assistedMaxSelect', 'assistedMaxOutputTokens', 'assistedTimeoutMs',
  'assistedMaxConcurrent', 'assistedBreakerThreshold', 'assistedBreakerCooldownMs', 'assistedContextChars',
];

/** 允许为 0 的非负整数字段（关闭保护窗口、冷却/启动延迟为 0 等）。 */
const NON_NEGATIVE_INT_KEYS = [
  // 注入预算：0 = 不限（按实际数据注入，不按字节/token/窗口比例截断）。
  'scopeMaxBytes',
  'scopeMaxTokens',
  'maxBytes',
  'globalMaxBytes',
  'indexMaxBytes',
  'indexMaxTokens',
  'coreMaxBytes',
  'activityGraceHours',
  'curatorStartupDelayMs',
  'curatorCooldownMs',
  'dreamingStartupDelayMs',
  'dreamingCooldownMs',
  'deepCooldownMs',
  'retrievalMaxBytes',
  'retrievalMaxTokens',
  'retrievalMaxQueryChars',
  // v2.2（允许为 0 = 关闭关联追溯 / 关闭日志）
  'retrievalRelatedDepth',
];

/**
 * 合并并校验配置。
 * @param {Record<string, unknown>} input
 * @returns {typeof DEFAULT_CONFIG & Record<string, unknown>}
 */
export function normalizeConfig(input = {}) {
  const config = { ...DEFAULT_CONFIG, ...input };
  for (const key of POSITIVE_INT_KEYS) {
    const value = Number(config[key]);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`dsh-memory-feiyu: ${key} 必须是正整数`);
    }
    config[key] = value;
  }
  for (const key of NON_NEGATIVE_INT_KEYS) {
    const value = Number(config[key]);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`dsh-memory-feiyu: ${key} 必须是非负整数`);
    }
    config[key] = value;
  }
  config.injectIndex = config.injectIndex !== false;
  config.autoSummary = config.autoSummary !== false;
  config.curatorEnabled = config.curatorEnabled !== false;
  config.curatorBackfill = config.curatorBackfill === true;
  config.curatorDurabilityGate = config.curatorDurabilityGate !== false;
  config.fullSyncOnDelete = config.fullSyncOnDelete !== false;
  config.coreEnabled = config.coreEnabled !== false;
  config.dreamingEnabled = config.dreamingEnabled !== false;
  config.deepEnabled = config.deepEnabled !== false;
  config.deepIncrementalEnabled = config.deepIncrementalEnabled !== false;
  config.deepConsolidationEnabled = config.deepConsolidationEnabled !== false;
  config.deepMemoirEnabled = config.deepMemoirEnabled !== false;
  config.memoirEnabled = config.memoirEnabled !== false;
  config.retrievalEnabled = config.retrievalEnabled !== false;
  // 2C-3：辅助检索模式与模型路由；关闭时不得改变原有检索/注入行为。
  config.assistedEnabled = config.assistedEnabled === true;
  config.assistedShadow = config.assistedShadow === true;
  config.assistedContextEnabled = config.assistedContextEnabled !== false;
  config.historyRebuildDir = String(config.historyRebuildDir ?? DEFAULT_CONFIG.historyRebuildDir).trim();
  config.assistedTriggerMode = String(config.assistedTriggerMode ?? DEFAULT_CONFIG.assistedTriggerMode).trim().toLowerCase();
  if (!['off', 'heuristic', 'always'].includes(config.assistedTriggerMode)) {
    throw new TypeError('dsh-memory-feiyu: assistedTriggerMode 必须是 off、heuristic 或 always');
  }
  config.assistedProvider = String(config.assistedProvider ?? '').trim().toLowerCase() || DEFAULT_CONFIG.assistedProvider;
  config.assistedModel = String(config.assistedModel ?? '').trim().toLowerCase() || DEFAULT_CONFIG.assistedModel;
  config.assistedReasoningEffort = String(config.assistedReasoningEffort ?? DEFAULT_CONFIG.assistedReasoningEffort).trim().toLowerCase();
  if (!['off', 'low', 'high', 'max'].includes(config.assistedReasoningEffort)) {
    throw new TypeError('dsh-memory-feiyu: assistedReasoningEffort 必须是 off、low、high 或 max');
  }
  // 后台记忆模型路由覆盖项：provider 与 model 必须同时给出，否则视为未配置。
  // 这里不做抛错——配置写了一半不应该让整个插件启动失败；由路由解析器忽略不完整覆盖。
  config.memoryModelProvider = String(config.memoryModelProvider ?? '').trim();
  config.memoryModel = String(config.memoryModel ?? '').trim();
  config.memoryReasoningEffort = String(config.memoryReasoningEffort ?? '').trim().toLowerCase();
  if (config.memoryReasoningEffort && !['off', 'low', 'medium', 'high'].includes(config.memoryReasoningEffort)) {
    throw new TypeError('dsh-memory-feiyu: memoryReasoningEffort 必须是 off、low、medium 或 high');
  }
  config.deepReasoningEffort = String(config.deepReasoningEffort ?? DEFAULT_CONFIG.deepReasoningEffort).toLowerCase();
  if (!['off', 'low', 'medium', 'high'].includes(config.deepReasoningEffort)) {
    throw new TypeError('dsh-memory-feiyu: deepReasoningEffort 必须是 off、low、medium 或 high');
  }
  if (config.deepMaxOutputTokensCap < config.deepMaxOutputTokens) {
    throw new TypeError('dsh-memory-feiyu: deepMaxOutputTokensCap 不能小于 deepMaxOutputTokens');
  }
  config.coreOverlapThreshold = Math.max(0, Math.min(0.95, Number(config.coreOverlapThreshold) || DEFAULT_CONFIG.coreOverlapThreshold));
  // 输出预算上限必须 ≥ 初始预算，否则自适应阶梯没有空间。
  if (config.dreamingMaxOutputTokensCap < config.dreamingMaxOutputTokens) {
    throw new TypeError('dsh-memory-feiyu: dreamingMaxOutputTokensCap 不能小于 dreamingMaxOutputTokens');
  }
  // 推理强度：默认 low；off 表示不向模型传该参数。
  config.dreamingReasoningEffort = String(config.dreamingReasoningEffort ?? DEFAULT_CONFIG.dreamingReasoningEffort).toLowerCase();
  if (!['off', 'low', 'medium', 'high'].includes(config.dreamingReasoningEffort)) {
    throw new TypeError('dsh-memory-feiyu: dreamingReasoningEffort 必须是 off、low、medium 或 high');
  }
  if (!['observe', 'enforce'].includes(String(config.hitStatsMode))) {
    throw new TypeError('dsh-memory-feiyu: hitStatsMode 必须是 observe 或 enforce');
  }
  config.hitStatsMode = String(config.hitStatsMode);
  // v2.2：召回倍率与遗忘近似阈值（浮点，允许配置但不能越界）。
  config.retrievalHistoryBoost = Math.max(1, Math.min(4, Number(config.retrievalHistoryBoost) || DEFAULT_CONFIG.retrievalHistoryBoost));
  config.forgetSimilarityThreshold = Math.max(0.2, Math.min(0.95, Number(config.forgetSimilarityThreshold) || DEFAULT_CONFIG.forgetSimilarityThreshold));
  config.retrievalLogEnabled = config.retrievalLogEnabled !== false;
  // 注入预算：token 与字节必须互相匹配，避免"有 token 余量却先被字节截断"。
  if (config.retrievalMaxTokens > 0 && config.retrievalMaxBytes > 0) {
    const implied = config.retrievalMaxTokens * 4;
    if (config.retrievalMaxBytes < implied) {
      config.retrievalMaxBytes = implied;
    }
  }
  if (!['off', 'preview', 'apply'].includes(config.longTermMode)) {
    throw new TypeError('dsh-memory-feiyu: longTermMode 必须是 off、preview 或 apply');
  }

  if (typeof config.privateWorkspace !== 'string' || config.privateWorkspace.trim() === '') {
    throw new TypeError('dsh-memory-feiyu: privateWorkspace 必填');
  }
  if (!path.isAbsolute(config.privateWorkspace)) {
    throw new TypeError('dsh-memory-feiyu: privateWorkspace 必须是绝对路径');
  }
  if (typeof config.memoryDir !== 'string' || config.memoryDir.trim() === '') {
    throw new TypeError('dsh-memory-feiyu: memoryDir 必填');
  }
  if (!path.isAbsolute(config.memoryDir)) {
    throw new TypeError('dsh-memory-feiyu: memoryDir 必须是绝对路径');
  }
  if (config.globalMemoryDir !== undefined && config.globalMemoryDir !== '' && !path.isAbsolute(config.globalMemoryDir)) {
    throw new TypeError('dsh-memory-feiyu: globalMemoryDir 必须是绝对路径');
  }
  if (config.globalMemoryDir === undefined) config.globalMemoryDir = '';

  // 预算字段统一语义：0 = 不限；只有正数才做相互校验。
  if (config.maxBytes > 0 && config.maxBytes < config.scopeMaxBytes + config.globalMaxBytes) {
    throw new TypeError('dsh-memory-feiyu: maxBytes 必须至少等于 scopeMaxBytes + globalMaxBytes');
  }
  if (config.coreMaxBytes > 0 && config.maxBytes > 0 && config.coreMaxBytes >= config.maxBytes) {
    throw new TypeError('dsh-memory-feiyu: coreMaxBytes 必须小于 maxBytes');
  }
  if (config.coreMaxBytes > 0 && config.coreItemMaxBytes > config.coreMaxBytes) {
    throw new TypeError('dsh-memory-feiyu: coreItemMaxBytes 不能大于 coreMaxBytes');
  }
  if (!(config.contextBudgetRatio >= 0 && config.contextBudgetRatio <= 0.08 + 1e-9)) {
    throw new TypeError('dsh-memory-feiyu: contextBudgetRatio 必须在 [0, 0.08] 内（0 = 不限）');
  }
  if (!(config.contextBudgetHardRatio >= 0 && config.contextBudgetHardRatio <= 0.1 + 1e-9)) {
    throw new TypeError('dsh-memory-feiyu: contextBudgetHardRatio 必须在 [0, 0.10] 内（0 = 不限）');
  }
  if (config.contextBudgetRatio > 0 && config.contextBudgetHardRatio > 0
      && config.contextBudgetHardRatio < config.contextBudgetRatio) {
    throw new TypeError('dsh-memory-feiyu: contextBudgetHardRatio 不能小于 contextBudgetRatio');
  }
  return config;
}

/**
 * 依据实际模型上下文窗口计算长期记忆预算。
 * 正常使用 8%，绝对不超过 10%；拿不到窗口时回退 8192 tokens。
 * @param {number|undefined|null} contextWindow
 * @param {typeof DEFAULT_CONFIG} config
 */
export function resolveContextBudget(contextWindow, config = DEFAULT_CONFIG) {
  const ratio = Number(config.contextBudgetRatio ?? 0);
  const hardRatio = Number(config.contextBudgetHardRatio ?? 0);
  // 0 = 不限：整块记忆注入不再按模型窗口比例封顶。
  if (!(ratio > 0)) {
    return {
      tokens: Number.POSITIVE_INFINITY,
      bytes: Number.POSITIVE_INFINITY,
      hardTokens: Number.POSITIVE_INFINITY,
      contextWindow: Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : null,
      source: 'unlimited',
      ratio: 0,
      hardRatio: hardRatio > 0 ? hardRatio : 0,
    };
  }
  if (Number.isSafeInteger(contextWindow) && contextWindow > 0) {
    const normalTokens = Math.floor(contextWindow * ratio);
    const hardTokens = Math.floor(contextWindow * hardRatio);
    const tokens = Math.max(1, Math.min(normalTokens, hardTokens));
    return {
      tokens,
      bytes: tokens * 4,
      hardTokens,
      contextWindow,
      source: 'model',
      ratio,
      hardRatio,
    };
  }
  const tokens = config.fallbackContextTokens ?? 8192;
  return {
    tokens,
    bytes: tokens * 4,
    hardTokens: tokens,
    contextWindow: null,
    source: 'fallback',
    ratio,
    hardRatio,
  };
}

/** 规范化路径，Windows 下大小写不敏感。 */
function comparablePath(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 判断 cwd 是否位于私人工作区内（含工作区根目录），防止 C:\memory-workspace2 误匹配。
 * @param {string|undefined|null} cwd
 * @param {string|undefined|null} privateWorkspace
 */
export function isWorkspacePath(cwd, privateWorkspace) {
  if (typeof cwd !== 'string' || cwd === '') return false;
  if (typeof privateWorkspace !== 'string' || privateWorkspace === '') return false;
  const target = comparablePath(cwd);
  const root = comparablePath(privateWorkspace);
  const relative = path.relative(root, target);
  if (relative === '') return true;
  if (relative.startsWith('..')) return false;
  if (path.isAbsolute(relative)) return false;
  return true;
}

/** 判断一个 agent 是否属于私人工作区。 */
export function isWorkspaceAgent(agent, privateWorkspace) {
  const cwd = agent?.session?.header?.cwd;
  return isWorkspacePath(cwd, privateWorkspace);
}

/** 供日志使用的工作区标签。 */
export function workspaceLabel(privateWorkspace) {
  return path.basename(path.resolve(privateWorkspace));
}
