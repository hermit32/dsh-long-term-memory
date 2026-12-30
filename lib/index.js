/**
 * dsh-memory-feiyu 的 DSH Host 插件入口。
 * 只在 privateWorkspace 内注册记忆工具并注入记忆快照；其他工作区完全隔离。
 *
 * 本文件刻意不 import 任何 DSH 运行时包：插件只依赖公开的 ctx 服务约定，
 * 这样既能被 DSH 加载，也能在 node --test 中对核心模块做独立测试。
 * @module dsh-memory-feiyu
 */
import { randomUUID, createHash } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { DEFAULT_CONFIG, normalizeConfig, isWorkspaceAgent, isWorkspacePath, resolveContextBudget } from './config.js';
import { MemoryStore, assertNoSecrets } from './store.js';
import { composeCurationContext } from './feiyu.js';
import {
  buildMemoryUpdate,
  buildSnapshot,
  diffSummarySections as diffLongTermSummarySections,
  entriesSyncState,
  lastMemorySync,
  MEMORY_SOURCE_KIND,
  splitSummarySections as splitLongTermSummarySections,
  summarySectionsState as longTermSummarySectionsState,
  summarySectionsStateHash as longTermSummarySectionsStateHash,
} from './injection.js';
import { CuratorService, extractTurns, isRootWorkspaceSession } from './curator.js';
import { lockSummaries, scrubSummaryForDeleted } from './summary.js';
import { searchMemories, tokenize } from './search.js';
import { byteLength, estimateTokens, sha256 } from './text.js';
import { UsageStore } from './usage.js';
import { rankByActivity, describeActivity } from './activity.js';
import { FloatingCore, parseCore, renderCore } from './core.js';
import { DreamingService, formatDreamRunResult } from './dreaming.js';
import { readDiary } from './diary.js';
import { MemoirStore, renderMemoirSection } from './memoir.js';
import { DeepMemoryService } from './deepmem.js';
import { buildRetrievalInjection, buildRecallQuery, recentQueryText, RECALL_SOURCE_KIND } from './retrieval.js';
import { searchUnified, renderRecallText, renderUnifiedToolResult, resolveCandidate, filterCandidates, SOURCE_LABEL, STATUS_LABEL, RECALL_HEADER } from './unified.js';
import { AssistedRetrieval, buildSafeCandidatePool, buildAssistedVectorQuery, DEFAULT_ASSISTED_OPTIONS } from './assisted-retrieval.js';
import { EmbeddingClient, contentHash as contentHashOf } from './embedding/client.js';
import { VectorIndex } from './embedding/index-store.js';
import { VectorRetriever } from './embedding/retriever.js';
import { RetrievalLog } from './retrieval-log.js';
import {
  resolveMemoryRoute as resolveMemoryRouteSafe,
  chatVerdict,
  agentNextSelection,
  agentLastSelection,
  privateHistoryState,
  HISTORY_STATE,
  historyHasPrivateContext,
  describeVerdict,
  isAllowedProvider,
  PRIVATE_MESSAGE_KINDS,
  isChannelFreeToolCall,
  CHANNEL_NOTICE,
  CHANNEL_BLOCK_NOTICE,
  MEMORY_PROVIDER_ALLOWLIST,
  ASSISTED_PROVIDER_ALLOWLIST,
  SAFE_MEMORY_ROUTE,
  resolveAssistedMemoryRoute,
} from './channel-guard.js';
import { classifyText, coverageOf, categoryPath, normalizeCategory, renderTaxonomyTree } from './taxonomy.js';
import { describeLifecycle, scoreSignificance, validityOf } from './lifecycle.js';

// 版本号只从 package.json 读，避免诊断里出现「代码已升级、版本还写着旧值」。
const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

export const name = 'dsh-memory-feiyu';

/** 设置页可实时修改的字段；它们由 Settings 服务以 volatile 引用传入。 */
export const VOLATILE_KEYS = [
  'scopeMaxBytes',
  'scopeMaxTokens',
  'maxBytes',
  'maxActiveMemories',
  'keepSummaryVersions',
  'injectIndex',
  'indexMaxBytes',
  'indexMaxTokens',
  'autoSummary',
  'maxSnapshotsPerSession',
  // v2.2：检索参数与可观测性都可即时调整
  'retrievalEnabled',
  'retrievalMaxBytes',
  'retrievalMaxTokens',
  'retrievalTopK',
  'retrievalMinScore',
  'retrievalCandidatesMax',
  'retrievalInjectMax',
  'retrievalContextTurns',
  'retrievalRelatedDepth',
  'retrievalHistoryBoost',
  'retrievalMaxPerTurn',
  'retrievalLogEnabled',
  'retrievalLogMaxLines',
  // 2C-3：模型辅助检索接线（默认关闭，支持 shadow）
  'assistedEnabled',
  'assistedShadow',
  'assistedTriggerMode',
  'assistedProvider',
  'assistedModel',
  'assistedReasoningEffort',
  'assistedPoolMax',
  'assistedMaxSelect',
  'assistedMaxOutputTokens',
  'assistedTimeoutMs',
  'assistedMaxConcurrent',
  'assistedBreakerThreshold',
  'assistedBreakerCooldownMs',
  'assistedContextEnabled',
  'assistedContextChars',
  'historyRebuildDir',
  'embeddingEnabled', 'embeddingKeepAlive', 'embeddingThreads', 'embeddingIdleSeconds',
  'embeddingColdTimeoutMs', 'embeddingWarmTimeoutMs', 'embeddingQueueMax', 'embeddingMaxFailures',
  'embeddingBreakerMs', 'embeddingBatchSize', 'embeddingMinSim', 'embeddingTopK', 'embeddingVectorOnlyMin',
  // v2.0：命中/活跃度/浮动核心/Dreaming 都可即时调整
  'hitStatsMode',
  'usageHalfLifeDays',
  'usageDailyHitCap',
  'activityGraceHours',
  'coreEnabled',
  'coreMaxItems',
  'coreMaxBytes',
  'coreItemMaxBytes',
  'coreMinSources',
  'dreamingEnabled',
  'dreamingIntervalHours',
  'dreamingMinNewMemories',
  'dreamingRunsPerDay',
  'dreamingHeatThreshold',
  'dreamingMaxOutputTokens',
  'dreamingMaxOutputTokensCap',
  'dreamingReasoningEffort',
  'dreamingMaxPendingCore',
  'dreamingPendingAttempts',
  'archiveRecallLimit',
  // v2.1：深度记忆 / 共同回忆录 / 相关性召回
  'deepEnabled',
  'deepIncrementalEnabled',
  'deepMinPendingTurns',
  'deepTurnsPerCall',
  'deepMaxOutputTokens',
  'deepMaxOutputTokensCap',
  'deepPendingScanMs',
  'deepConsolidationEnabled',
  'deepConsolidationIntervalHours',
  'deepConsolidationMinEntries',
  'deepConsolidationRunsPerDay',
  // 2.4.2：周期整合按真实新增分批；上面两个旧参数（IntervalHours/MinEntries）仅作兼容保留，已停用。
  'deepConsolidationBatchSize',
  'deepConsolidationCandidateMax',
  'deepConsolidationInputMaxBytes',
  'deepReasoningEffort',
  'deepTransientTtlHours',
  'deepMemoirEnabled',
  'deepMemoirMinSignals',
  'memoirEnabled',
  'memoirMaxItems',
  'retrievalEnabled',
  'retrievalMaxBytes',
  'retrievalMaxTokens',
  'retrievalTopK',
  'retrievalMinScore',
  'memoryModelProvider',
  'memoryModel',
  'memoryReasoningEffort',
];

/** 运行时配置。volatile 字段会出现在设置页，并即时影响记忆行为。 */
export const Config = z.object({
  privateWorkspace: z.string().required(),
  memoryDir: z.string().required(),
  globalMemoryDir: z.string().default(''),
  scopeMaxBytes: z.number().step(1).min(0).default(DEFAULT_CONFIG.scopeMaxBytes).volatile(),
  scopeMaxTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.scopeMaxTokens).volatile(),
  maxBytes: z.number().step(1).min(0).default(DEFAULT_CONFIG.maxBytes).volatile(),
  globalMaxBytes: z.number().step(1).min(0).default(DEFAULT_CONFIG.globalMaxBytes),
  consolidateMaxBytes: z.number().step(1).min(1000).default(DEFAULT_CONFIG.consolidateMaxBytes),
  consolidateMaxTokens: z.number().step(1).min(1).default(DEFAULT_CONFIG.consolidateMaxTokens),
  curateMaxBytes: z.number().step(1).min(1000).default(DEFAULT_CONFIG.curateMaxBytes),
  curateMaxTokens: z.number().step(1).min(1).default(DEFAULT_CONFIG.curateMaxTokens),
  curateEntriesShown: z.number().step(1).min(1).default(DEFAULT_CONFIG.curateEntriesShown),
  keepSummaryVersions: z.number().step(1).min(1).default(DEFAULT_CONFIG.keepSummaryVersions).volatile(),
  rawArchiveMaxBytes: z.number().step(1).min(1000).default(DEFAULT_CONFIG.rawArchiveMaxBytes),
  maxActiveMemories: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxActiveMemories).volatile(),
  injectIndex: z.boolean().default(DEFAULT_CONFIG.injectIndex).volatile(),
  indexMaxBytes: z.number().step(1).min(0).default(DEFAULT_CONFIG.indexMaxBytes).volatile(),
  indexMaxTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.indexMaxTokens).volatile(),
  contextBudgetRatio: z.number().min(0).max(0.08).default(DEFAULT_CONFIG.contextBudgetRatio),
  contextBudgetHardRatio: z.number().min(0).max(0.1).default(DEFAULT_CONFIG.contextBudgetHardRatio),
  fallbackContextTokens: z.number().step(1).min(1).default(DEFAULT_CONFIG.fallbackContextTokens),
  autoSummary: z.boolean().default(DEFAULT_CONFIG.autoSummary).volatile(),
  maxSnapshotsPerSession: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxSnapshotsPerSession).volatile(),
  digestMaxBytes: z.number().step(1).min(256).default(DEFAULT_CONFIG.digestMaxBytes),
  digestMaxTokens: z.number().step(1).min(64).default(DEFAULT_CONFIG.digestMaxTokens),
  digestRecentEntries: z.number().step(1).min(1).default(DEFAULT_CONFIG.digestRecentEntries),
  digestSummaryMaxBytes: z.number().step(1).min(200).default(DEFAULT_CONFIG.digestSummaryMaxBytes),
  digestIntervalTurns: z.number().step(1).min(1).default(DEFAULT_CONFIG.digestIntervalTurns),
  maxDigestMessages: z.number().step(1).min(1).default(DEFAULT_CONFIG.maxDigestMessages),
  digestTotalBytes: z.number().step(1).min(1000).default(DEFAULT_CONFIG.digestTotalBytes),
  digestTotalTokens: z.number().step(1).min(256).default(DEFAULT_CONFIG.digestTotalTokens),
  fullSyncChangedEntries: z.number().step(1).min(1).default(DEFAULT_CONFIG.fullSyncChangedEntries),
  fullSyncOnDelete: z.boolean().default(DEFAULT_CONFIG.fullSyncOnDelete),
  longTermSynthesisMaxBytes: z.number().step(1).min(1000).default(DEFAULT_CONFIG.longTermSynthesisMaxBytes),
  longTermSynthesisMaxTokens: z.number().step(1).min(100).default(DEFAULT_CONFIG.longTermSynthesisMaxTokens),
  longTermMaxOutputTokens: z.number().step(1).min(100).default(DEFAULT_CONFIG.longTermMaxOutputTokens),
  longTermMode: z.string().default(DEFAULT_CONFIG.longTermMode),
  curatorBackfill: z.boolean().default(DEFAULT_CONFIG.curatorBackfill),
  curatorEnabled: z.boolean().default(DEFAULT_CONFIG.curatorEnabled),
  curatorThresholdTurns: z.number().step(1).min(1).default(DEFAULT_CONFIG.curatorThresholdTurns),
  curatorSessionsPerBatch: z.number().step(1).min(1).max(32).default(DEFAULT_CONFIG.curatorSessionsPerBatch),
  curatorBatchesPerRun: z.number().step(1).min(1).max(32).default(DEFAULT_CONFIG.curatorBatchesPerRun),
  curatorTurnsPerSlice: z.number().step(1).min(1).max(50).default(DEFAULT_CONFIG.curatorTurnsPerSlice),
  curatorMaxBytes: z.number().step(1).min(1000).default(DEFAULT_CONFIG.curatorMaxBytes),
  curatorMaxTokens: z.number().step(1).min(100).default(DEFAULT_CONFIG.curatorMaxTokens),
  curatorBatchBytes: z.number().step(1).min(1000).default(DEFAULT_CONFIG.curatorBatchBytes),
  curatorBatchTokens: z.number().step(1).min(100).default(DEFAULT_CONFIG.curatorBatchTokens),
  curatorMaxOutputTokens: z.number().step(1).min(100).default(DEFAULT_CONFIG.curatorMaxOutputTokens),
  curatorTimeoutMs: z.number().step(1).min(1000).default(DEFAULT_CONFIG.curatorTimeoutMs),
  curatorEntriesShown: z.number().step(1).min(1).default(DEFAULT_CONFIG.curatorEntriesShown),
  curatorRunsPerHour: z.number().step(1).min(1).default(DEFAULT_CONFIG.curatorRunsPerHour),
  curatorStartupDelayMs: z.number().step(1).min(0).default(DEFAULT_CONFIG.curatorStartupDelayMs),
  curatorCooldownMs: z.number().step(1).min(0).default(DEFAULT_CONFIG.curatorCooldownMs),
  curatorDurabilityGate: z.boolean().default(DEFAULT_CONFIG.curatorDurabilityGate),
  // v2.0
  hitStatsMode: z.string().default(DEFAULT_CONFIG.hitStatsMode).volatile(),
  usageHalfLifeDays: z.number().step(1).min(1).default(DEFAULT_CONFIG.usageHalfLifeDays).volatile(),
  usageDailyHitCap: z.number().step(1).min(1).default(DEFAULT_CONFIG.usageDailyHitCap).volatile(),
  activityGraceHours: z.number().step(1).min(0).default(DEFAULT_CONFIG.activityGraceHours).volatile(),
  usageCompactAfterLines: z.number().step(1).min(200).default(DEFAULT_CONFIG.usageCompactAfterLines),
  coreEnabled: z.boolean().default(DEFAULT_CONFIG.coreEnabled).volatile(),
  coreMaxItems: z.number().step(1).min(1).max(10).default(DEFAULT_CONFIG.coreMaxItems).volatile(),
  coreItemMaxBytes: z.number().step(1).min(120).default(DEFAULT_CONFIG.coreItemMaxBytes).volatile(),
  coreMaxBytes: z.number().step(1).min(0).default(DEFAULT_CONFIG.coreMaxBytes).volatile(),
  coreMinSources: z.number().step(1).min(1).default(DEFAULT_CONFIG.coreMinSources).volatile(),
  coreOverlapThreshold: z.number().min(0).max(0.95).default(DEFAULT_CONFIG.coreOverlapThreshold),
  dreamingEnabled: z.boolean().default(DEFAULT_CONFIG.dreamingEnabled).volatile(),
  dreamingIntervalHours: z.number().step(1).min(1).default(DEFAULT_CONFIG.dreamingIntervalHours).volatile(),
  dreamingMinNewMemories: z.number().step(1).min(1).default(DEFAULT_CONFIG.dreamingMinNewMemories).volatile(),
  dreamingRunsPerDay: z.number().step(1).min(1).default(DEFAULT_CONFIG.dreamingRunsPerDay).volatile(),
  dreamingHeatThreshold: z.number().step(1).min(1).default(DEFAULT_CONFIG.dreamingHeatThreshold).volatile(),
  dreamingMaxBytes: z.number().step(1).min(4000).default(DEFAULT_CONFIG.dreamingMaxBytes),
  dreamingMaxTokens: z.number().step(1).min(1000).default(DEFAULT_CONFIG.dreamingMaxTokens),
  dreamingMaxOutputTokens: z.number().step(1).min(200).default(DEFAULT_CONFIG.dreamingMaxOutputTokens).volatile(),
  // 2.0.4：自适应输出预算上限（确认截断后才逐级升档），以及 Dreaming 推理强度与待处理队列容量。
  dreamingMaxOutputTokensCap: z.number().step(1).min(200).default(DEFAULT_CONFIG.dreamingMaxOutputTokensCap).volatile(),
  dreamingReasoningEffort: z.string().default(DEFAULT_CONFIG.dreamingReasoningEffort).volatile(),
  dreamingMaxPendingCore: z.number().step(1).min(1).default(DEFAULT_CONFIG.dreamingMaxPendingCore).volatile(),
  dreamingPendingAttempts: z.number().step(1).min(1).default(DEFAULT_CONFIG.dreamingPendingAttempts).volatile(),
  dreamingTimeoutMs: z.number().step(1).min(1000).default(DEFAULT_CONFIG.dreamingTimeoutMs),
  dreamingCooldownMs: z.number().step(1).min(0).default(DEFAULT_CONFIG.dreamingCooldownMs),
  dreamingStartupDelayMs: z.number().step(1).min(0).default(DEFAULT_CONFIG.dreamingStartupDelayMs),
  dreamingCandidates: z.number().step(1).min(1).default(DEFAULT_CONFIG.dreamingCandidates),
  archiveRecallLimit: z.number().step(1).min(1).default(DEFAULT_CONFIG.archiveRecallLimit).volatile(),
  // v2.1：深度记忆 / 共同回忆录 / 相关性召回
  deepEnabled: z.boolean().default(DEFAULT_CONFIG.deepEnabled).volatile(),
  deepIncrementalEnabled: z.boolean().default(DEFAULT_CONFIG.deepIncrementalEnabled).volatile(),
  deepMinPendingTurns: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepMinPendingTurns).volatile(),
  deepTurnsPerCall: z.number().step(1).min(1).max(50).default(DEFAULT_CONFIG.deepTurnsPerCall).volatile(),
  deepMaxBytes: z.number().step(1).min(4000).default(DEFAULT_CONFIG.deepMaxBytes),
  deepMaxTokens: z.number().step(1).min(1000).default(DEFAULT_CONFIG.deepMaxTokens),
  deepMaxContentBytes: z.number().step(1).min(400).default(DEFAULT_CONFIG.deepMaxContentBytes),
  deepMaxOutputTokens: z.number().step(1).min(200).default(DEFAULT_CONFIG.deepMaxOutputTokens).volatile(),
  deepMaxOutputTokensCap: z.number().step(1).min(200).default(DEFAULT_CONFIG.deepMaxOutputTokensCap).volatile(),
  deepPendingScanMs: z.number().step(1).min(60000).default(DEFAULT_CONFIG.deepPendingScanMs).volatile(),
  deepReasoningEffort: z.string().default(DEFAULT_CONFIG.deepReasoningEffort).volatile(),
  deepRunsPerHour: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepRunsPerHour),
  deepCooldownMs: z.number().step(1).min(0).default(DEFAULT_CONFIG.deepCooldownMs),
  deepMaxOpsPerCall: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepMaxOpsPerCall),
  deepMaxSessionsPerRun: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepMaxSessionsPerRun),
  deepTimeoutMs: z.number().step(1).min(1000).default(DEFAULT_CONFIG.deepTimeoutMs),
  deepConsolidationEnabled: z.boolean().default(DEFAULT_CONFIG.deepConsolidationEnabled).volatile(),
  // 2.4.2：旧参数仍接受（兼容旧 profile），但新机制不再读取。
  deepConsolidationIntervalHours: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepConsolidationIntervalHours).volatile(),
  deepConsolidationMinEntries: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepConsolidationMinEntries).volatile(),
  deepConsolidationRunsPerDay: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepConsolidationRunsPerDay).volatile(),
  deepConsolidationBatchSize: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepConsolidationBatchSize).volatile(),
  deepConsolidationCandidateMax: z.number().step(1).min(0).default(DEFAULT_CONFIG.deepConsolidationCandidateMax).volatile(),
  deepConsolidationInputMaxBytes: z.number().step(1).min(2000).default(DEFAULT_CONFIG.deepConsolidationInputMaxBytes).volatile(),
  deepTransientTtlHours: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepTransientTtlHours).volatile(),
  deepMemoirEnabled: z.boolean().default(DEFAULT_CONFIG.deepMemoirEnabled).volatile(),
  deepMemoirMinSignals: z.number().step(1).min(1).default(DEFAULT_CONFIG.deepMemoirMinSignals).volatile(),
  memoirEnabled: z.boolean().default(DEFAULT_CONFIG.memoirEnabled).volatile(),
  memoirMaxItems: z.number().step(1).min(1).default(DEFAULT_CONFIG.memoirMaxItems).volatile(),
  memoirItemMaxBytes: z.number().step(1).min(200).default(DEFAULT_CONFIG.memoirItemMaxBytes),
  retrievalEnabled: z.boolean().default(DEFAULT_CONFIG.retrievalEnabled).volatile(),
  retrievalMaxBytes: z.number().step(1).min(0).default(DEFAULT_CONFIG.retrievalMaxBytes).volatile(),
  retrievalMaxTokens: z.number().step(1).min(0).default(DEFAULT_CONFIG.retrievalMaxTokens).volatile(),
  retrievalTopK: z.number().step(1).min(1).default(DEFAULT_CONFIG.retrievalTopK).volatile(),
  retrievalMinScore: z.number().step(1).min(1).default(DEFAULT_CONFIG.retrievalMinScore).volatile(),
  retrievalMaxQueryChars: z.number().step(1).min(200).default(DEFAULT_CONFIG.retrievalMaxQueryChars),
  // v2.2：统一检索 / 每轮召回 / 可观测性
  retrievalCandidatesMax: z.number().step(1).min(1).max(200).default(DEFAULT_CONFIG.retrievalCandidatesMax).volatile(),
  retrievalInjectMax: z.number().step(1).min(1).max(50).default(DEFAULT_CONFIG.retrievalInjectMax).volatile(),
  retrievalContextTurns: z.number().step(1).min(0).max(20).default(DEFAULT_CONFIG.retrievalContextTurns).volatile(),
  retrievalRelatedDepth: z.number().step(1).min(0).max(4).default(DEFAULT_CONFIG.retrievalRelatedDepth).volatile(),
  retrievalHistoryBoost: z.number().min(1).max(4).default(DEFAULT_CONFIG.retrievalHistoryBoost).volatile(),
  retrievalMaxPerTurn: z.number().step(1).min(1).max(6).default(DEFAULT_CONFIG.retrievalMaxPerTurn).volatile(),
  retrievalLogEnabled: z.boolean().default(DEFAULT_CONFIG.retrievalLogEnabled).volatile(),
  retrievalLogMaxLines: z.number().step(1).min(100).default(DEFAULT_CONFIG.retrievalLogMaxLines).volatile(),
  // 2C-3：模型辅助检索接线
  assistedEnabled: z.boolean().default(DEFAULT_CONFIG.assistedEnabled).volatile(),
  assistedShadow: z.boolean().default(DEFAULT_CONFIG.assistedShadow).volatile(),
  assistedTriggerMode: z.string().default(DEFAULT_CONFIG.assistedTriggerMode).volatile(),
  assistedProvider: z.string().default(DEFAULT_CONFIG.assistedProvider).volatile(),
  assistedModel: z.string().default(DEFAULT_CONFIG.assistedModel).volatile(),
  assistedReasoningEffort: z.string().default(DEFAULT_CONFIG.assistedReasoningEffort).volatile(),
  assistedPoolMax: z.number().step(1).min(1).max(100).default(DEFAULT_CONFIG.assistedPoolMax).volatile(),
  assistedMaxSelect: z.number().step(1).min(1).max(50).default(DEFAULT_CONFIG.assistedMaxSelect).volatile(),
  assistedMaxOutputTokens: z.number().step(1).min(64).max(16000).default(DEFAULT_CONFIG.assistedMaxOutputTokens).volatile(),
  assistedTimeoutMs: z.number().step(1).min(100).max(120000).default(DEFAULT_CONFIG.assistedTimeoutMs).volatile(),
  assistedMaxConcurrent: z.number().step(1).min(1).max(4).default(DEFAULT_CONFIG.assistedMaxConcurrent).volatile(),
  assistedBreakerThreshold: z.number().step(1).min(1).max(20).default(DEFAULT_CONFIG.assistedBreakerThreshold).volatile(),
  assistedBreakerCooldownMs: z.number().step(1).min(1000).max(3600000).default(DEFAULT_CONFIG.assistedBreakerCooldownMs).volatile(),
  assistedContextEnabled: z.boolean().default(DEFAULT_CONFIG.assistedContextEnabled).volatile(),
  assistedContextChars: z.number().step(1).min(1).max(4000).default(DEFAULT_CONFIG.assistedContextChars).volatile(),
  historyRebuildDir: z.string().default(DEFAULT_CONFIG.historyRebuildDir).volatile(),
  forgetSimilarityThreshold: z.number().min(0.2).max(0.95).default(DEFAULT_CONFIG.forgetSimilarityThreshold),
  memoryModelProvider: z.string().default(DEFAULT_CONFIG.memoryModelProvider).volatile(),
  memoryModel: z.string().default(DEFAULT_CONFIG.memoryModel).volatile(),
  memoryReasoningEffort: z.string().default(DEFAULT_CONFIG.memoryReasoningEffort).volatile(),
  // v2.3.0：本地语义检索（BGE-M3 ONNX INT8 / CPU / stdio worker）
  embeddingEnabled: z.boolean().default(DEFAULT_CONFIG.embeddingEnabled).volatile(),
  embeddingKeepAlive: z.boolean().default(DEFAULT_CONFIG.embeddingKeepAlive).volatile(),
  embeddingThreads: z.number().step(1).min(1).max(16).default(DEFAULT_CONFIG.embeddingThreads).volatile(),
  embeddingIdleSeconds: z.number().step(1).min(30).max(86400).default(DEFAULT_CONFIG.embeddingIdleSeconds).volatile(),
  embeddingColdTimeoutMs: z.number().step(500).min(2000).max(180000).default(DEFAULT_CONFIG.embeddingColdTimeoutMs).volatile(),
  embeddingWarmTimeoutMs: z.number().step(100).min(500).max(60000).default(DEFAULT_CONFIG.embeddingWarmTimeoutMs).volatile(),
  embeddingQueueMax: z.number().step(1).min(1).max(64).default(DEFAULT_CONFIG.embeddingQueueMax).volatile(),
  embeddingMaxFailures: z.number().step(1).min(1).max(10).default(DEFAULT_CONFIG.embeddingMaxFailures).volatile(),
  embeddingBreakerMs: z.number().step(1000).min(10000).default(DEFAULT_CONFIG.embeddingBreakerMs).volatile(),
  embeddingBatchSize: z.number().step(1).min(1).max(64).default(DEFAULT_CONFIG.embeddingBatchSize).volatile(),
  embeddingMinSim: z.number().min(0.05).max(0.95).default(DEFAULT_CONFIG.embeddingMinSim).volatile(),
  embeddingTopK: z.number().step(1).min(1).max(200).default(DEFAULT_CONFIG.embeddingTopK).volatile(),
  embeddingVectorOnlyMin: z.number().min(0.3).max(0.95).default(DEFAULT_CONFIG.embeddingVectorOnlyMin).volatile(),
  embeddingDim: z.number().step(1).min(64).default(DEFAULT_CONFIG.embeddingDim),
  embeddingModelTag: z.string().default(DEFAULT_CONFIG.embeddingModelTag),
  embeddingModelVersion: z.string().default(DEFAULT_CONFIG.embeddingModelVersion),
  embeddingPython: z.string().default(DEFAULT_CONFIG.embeddingPython),
  embeddingWorker: z.string().default(DEFAULT_CONFIG.embeddingWorker),
  embeddingModelDir: z.string().default(DEFAULT_CONFIG.embeddingModelDir),
});

/** volatile 字段在配置里是引用；读取当前有效值。 */
function readConfig(rawConfig) {
  const plain = { ...rawConfig };
  for (const key of VOLATILE_KEYS) {
    const value = plain[key];
    if (value && typeof value.get === 'function') plain[key] = value.get();
  }
  return normalizeConfig(plain);
}

/** 本地创建一条带稳定身份的 user 消息，避免依赖 dsh-llm 的构建产物。 */
function createUserMessage(input) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: structuredClone(input.content),
    source: structuredClone(input.source),
  });
}

function logWarn(ctx, message, error) {
  try {
    ctx.logger?.warn?.(`[dsh-memory-feiyu] ${message}${error ? `: ${String(error?.message ?? error)}` : ''}`);
  } catch {
    // 日志失败不影响记忆功能。
  }
}

/* ------------------------- 设置页写操作的本机 HTTP 接口 ------------------------- */

const API_PREFIX = '/api/dsh-memory-feiyu';
const CLIENT_HEADER = 'x-dsh-memory-client';
const CLIENT_VALUE = 'dsh-memory-feiyu/1';
const MAX_BODY = 64 * 1024;

function jsonReply(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

async function readJsonBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_BODY) throw new Error('请求体过大');
    chunks.push(buffer);
  }
  if (length === 0) return {};
  const text = Buffer.concat(chunks, length).toString('utf8');
  if (text.includes('\uFFFD')) throw new Error('请求体不是合法 UTF-8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}


function objectSchema(properties, required = []) {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

/** 是否为私人工作区的根会话（子代理、fork 子会话、其他工作区都拒绝）。 */
function isRootWorkspaceAgent(agent, privateWorkspace) {
  if (!isWorkspaceAgent(agent, privateWorkspace)) return false;
  const header = agent?.session?.header;
  if (!header) return false;
  if (header.parentSession) return false;
  if (header.origin === 'subagent') return false;
  if (Number(header.delegationDepth ?? 0) > 0) return false;
  return true;
}

function parseTraceText(trace) {
  const text = String(trace ?? '');
  const session = /session=([^\s]+)/.exec(text)?.[1] ?? '';
  const turn = Number.parseInt(/turn=(\d+)/.exec(text)?.[1] ?? '', 10);
  const seq = /seq=(\d+)(?:-(\d+))?/.exec(text);
  return {
    sessionId: session,
    turn: Number.isInteger(turn) ? turn : 0,
    seqStart: seq ? Number.parseInt(seq[1], 10) : 0,
    seqEnd: seq ? Number.parseInt(seq[2] ?? seq[1], 10) : 0,
  };
}

function quoteHash(quote) {
  return createHash('sha256').update(String(quote ?? ''), 'utf8').digest('hex');
}

function recentConversationText(agent, maxTurns = 2, maxChars = 6000) {
  try {
    const events = agent?.session?.snapshotEvents?.() ?? [];
    const turns = extractTurns(events).slice(-maxTurns);
    let text = turns.map((turn) => {
      const messages = turn.messages.map((message) => `${message.role.toUpperCase()}: ${message.text}`).join('\n');
      return `[turn ${turn.turn} | seq ${turn.startSeq}-${turn.endSeq}]\n${messages}`;
    }).join('\n\n');
    if (!text) {
      const messages = (agent?.session?.deriveMessages?.() ?? []).slice(-6);
      text = messages.map((message) => {
        const content = Array.isArray(message?.content)
          ? message.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
          : String(message?.content ?? '');
        return `${String(message?.role ?? 'user').toUpperCase()}: ${content}`;
      }).join('\n');
    }
    const chars = Array.from(text);
    return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : text;
  } catch {
    return '';
  }
}

/** 四层溯源校验：指纹、会话存在、坐标命中、正文支持（启发式，不冒充语义验证）。 */
async function buildTraceReport(entry, sessionQuery, privateWorkspace) {
  const hashVerdict = MemoryStore.verifyQuote(entry);
  const evidence = Array.isArray(entry.evidence) && entry.evidence.length > 0
    ? entry.evidence
    : (entry.quote ? [{ ...parseTraceText(entry.trace), quote: entry.quote, quoteHash: entry.quoteHash }] : []);
  const levels = {
    quoteHash: hashVerdict,
    session: evidence.length === 0 ? 'legacy' : 'unknown',
    location: evidence.length === 0 ? 'legacy' : 'unknown',
    support: evidence.length === 0 ? 'legacy' : 'unverified',
  };
  const details = [];
  if (evidence.length > 0 && sessionQuery?.readSession) {
    for (const item of evidence) {
      if (!item.sessionId) continue;
      try {
        const loaded = await sessionQuery.readSession(item.sessionId);
        const header = loaded?.header;
        if (!header || !isWorkspacePath(header.cwd, privateWorkspace)) {
          levels.session = 'missing';
          details.push(`${item.sessionId}: 会话不存在或不属于私人工作区`);
          continue;
        }
        levels.session = 'verified';
        const turns = extractTurns(loaded.events ?? []);
        const turn = turns.find((candidate) => candidate.turn === Number(item.turn));
        if (!turn) {
          levels.location = 'mismatch';
          details.push(`${item.sessionId}: 找不到 turn ${item.turn}`);
          continue;
        }
        const start = Number(item.seqStart) || turn.startSeq;
        const end = Number(item.seqEnd) || turn.endSeq;
        const inRange = start >= turn.startSeq && end <= turn.endSeq && String(turn.text).includes(String(item.quote));
        levels.location = inRange ? 'verified' : 'mismatch';
        if (!inRange) details.push(`${item.sessionId}: 引文不在 turn ${item.turn} 的 seq ${start}-${end} 内`);
        if (String(item.quoteHash) !== quoteHash(item.quote)) {
          levels.quoteHash = 'mismatch';
          details.push(`${item.sessionId}: 证据引文哈希不一致`);
        }
        const normalizedQuote = String(item.quote).replace(/\s+/g, ' ').trim();
        const normalizedContent = String(entry.content ?? '').replace(/\s+/g, ' ');
        if (normalizedQuote && normalizedContent.includes(normalizedQuote)) levels.support = 'quote-in-content';
        else if (normalizedQuote && normalizedQuote.split(/[，。；、,.;\s]+/).filter((part) => part.length >= 2).some((part) => normalizedContent.includes(part))) levels.support = 'heuristic-overlap';
      } catch (error) {
        levels.session = 'missing';
        details.push(`${item.sessionId}: ${String(error?.message ?? error)}`);
      }
    }
  }
  let overall = 'unverified';
  if (levels.quoteHash === 'mismatch') overall = 'mismatch';
  else if (levels.quoteHash === 'legacy') overall = 'legacy';
  else if (levels.session === 'verified' && levels.location === 'verified') overall = 'source-verified';
  else if (levels.quoteHash === 'verified') overall = 'hash-only';
  return { levels, overall, evidence, details };
}
/** 工具执行的渠道门禁（由 apply 注入；未注入时按未授权处理，避免漏网）。 */
let channelGate = null;

function textTool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, exec) {
      // v2.2.1：除纯静态操作外，读取私人记忆前必须确认当前聊天渠道已授权。
      const safeArgs = args ?? {};
      if (channelGate && !isChannelFreeToolCall(definition.name, safeArgs)) {
        const verdict = channelGate(exec, definition.name);
        if (!verdict?.allowed) return CHANNEL_NOTICE;
      }
      return definition.execute(safeArgs, exec);
    },
  };
}

/** 格式化检索结果：包含完整原始记录和原始 ID。 */
function formatSearchResults(results, queryLabel) {
  if (results.length === 0) return `没有找到与「${queryLabel}」匹配的记忆。`;
  const blocks = results.map((entry) => {
    const lines = [
      `## ${entry.id}`,
      `- 时间: ${entry.createdAt}`,
      `- 标签: ${(entry.tags ?? []).join(', ') || '无标签'}`,
      `- 来源: ${entry.source || '未注明'}`,
      `- 上下文: ${entry.context || '未注明'}`,
      `- 重要度: ${entry.importance ?? 1}`,
      `- 概述: ${entry.summary || '（无概述）'}`,
      `- 相关度: ${entry.score ?? 0}`,
      '- 正文:',
      ...String(entry.content ?? '').split('\n').map((line) => `  ${line}`),
    ];
    return lines.join('\n');
  });
  return `找到 ${results.length} 条原始记忆：\n\n${blocks.join('\n\n')}`;
}

/** 格式化回忆结果：明确标出层次，并说明回忆不等于恢复。 */
function formatRecallResults(results, queryLabel, scope = 'archive') {
  const scopeLabel = { archive: '冷库', all: '冷库 + 短期', active: '短期' }[scope] ?? scope;
  if (results.length === 0) return `在${scopeLabel}里没有找到与「${queryLabel}」匹配的记忆。`;
  const blocks = results.map((entry) => {
    const layer = entry.layer === 'archive' ? '冷库（未参与日常注入）' : '短期（活动）';
    return [
      `## ${entry.id}`,
      `- 所在层: ${layer}${entry.archivedAt ? ` · 归档于 ${entry.archivedAt}` : ''}`,
      `- 时间: ${entry.createdAt}`,
      `- 标签: ${(entry.tags ?? []).join(', ') || '无标签'}`,
      `- 概述: ${entry.summary || '（无概述）'}`,
      `- 相关度: ${entry.score ?? 0}`,
      '- 正文:',
      ...String(entry.content ?? '').split('\n').map((line) => `  ${line}`),
    ].join('\n');
  });
  return [
    `在${scopeLabel}里找到 ${results.length} 条记忆：`,
    '（回忆是只读的：冷库条目不会影响日常注入与默认检索，也不会自动搬回短期记忆。确实需要重新启用时，用 memory_restore 恢复。）',
    '',
    blocks.join('\n\n'),
  ].join('\n');
}

/** 读取原始配置值：host 的 volatile 字段是 Ref，这里做兼容解引用。 */
function readRawValue(rawConfig, key) {
  const value = rawConfig?.[key];
  if (value && typeof value.get === 'function') {
    try { return value.get(); } catch { return undefined; }
  }
  return value;
}

/**
 * 启动诊断：加载开始/失败时也要留下记录。
 * 旧实现只在 apply 成功后写 runtime.json，一旦加载失败就会残留上一版本的状态，
 * 排查时容易误判"插件仍在运行"。这里先写 starting，失败时改写 failed。
 */
async function writeStartupDiagnostics(memoryDir, payload) {
  if (!memoryDir) return;
  try {
    await fs.mkdir(memoryDir, { recursive: true });
    const file = path.join(memoryDir, 'runtime.json');
    await fs.writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } catch {
    // 诊断写盘失败不影响插件加载本身。
  }
}

/**
 * 插件入口。
 * @param {{tools: object, get: Function, on: Function, effect: Function, logger?: object}} ctx
 * @param {Record<string, unknown>} rawConfig
 */
export async function apply(ctx, rawConfig) {
  const startedAt = new Date().toISOString();
  let memoryDir = '';
  try {
    const raw = readRawValue(rawConfig, 'memoryDir');
    if (typeof raw === 'string' && raw.trim() !== '') memoryDir = path.resolve(raw);
  } catch {
    memoryDir = '';
  }
  const base = { startedAt, packageVersion: PACKAGE_VERSION, applyCompleted: false };
  await writeStartupDiagnostics(memoryDir, { ...base, status: 'starting' });
  try {
    await applyInner(ctx, rawConfig);
  } catch (error) {
    const message = String(error?.message ?? error);
    await writeStartupDiagnostics(memoryDir, {
      ...base,
      status: 'failed',
      error: message,
      failedAt: new Date().toISOString(),
    });
    throw error;
  }
}

/** 插件主体的实际初始化流程（由 apply 包装，负责失败诊断）。 */
async function applyInner(ctx, rawConfig) {
  let config = readConfig(rawConfig);
  const usage = new UsageStore({
    memoryDir: config.memoryDir,
    dailyHitCap: config.usageDailyHitCap,
    compactAfterLines: config.usageCompactAfterLines,
    logger: ctx.logger,
  });
  await usage.init();
  const store = new MemoryStore({
    memoryDir: config.memoryDir,
    globalMemoryDir: config.globalMemoryDir,
    maxActiveMemories: config.maxActiveMemories,
    rawArchiveMaxBytes: config.rawArchiveMaxBytes,
    keepSummaryVersions: config.keepSummaryVersions,
    maxContentBytes: config.consolidateMaxBytes,
    usage,
    usageHalfLifeDays: config.usageHalfLifeDays,
    activityGraceHours: config.activityGraceHours,
    logger: ctx.logger,
  });
  await store.init();
  // v2.2：删除/遗忘的近似判定阈值与可插拔相似度（默认内置 bigram；后续可换成 Embedding）。
  store.forgetSimilarityThreshold = Number(config.forgetSimilarityThreshold ?? 0.55);
  // v2.2：检索元数据日志（只记元数据，不记正文）。
  let countersFlushedAt = 0;
  const retrievalLog = new RetrievalLog({
    file: path.join(config.memoryDir, 'retrieval_log.jsonl'),
    llmFile: path.join(config.memoryDir, 'llm_calls.jsonl'),
    maxLines: Number(config.retrievalLogMaxLines ?? 2000),
    enabled: config.retrievalLogEnabled !== false,
    logger: ctx.logger,
    // 计数变化后（节流）刷新 runtime.json，避免把启动快照当实时状态。
    onChanged: (counters) => {
      const now = Date.now();
      if (now - countersFlushedAt < 5000) return;
      countersFlushedAt = now;
      try { writeDiagnostics(); } catch { /* 忽略 */ }
    },
  });

  /* ------------------------- v2.2.1 聊天渠道守卫 ------------------------- */
  // 每个会话的渠道状态：谁能读到私人记忆、是否已经往历史里放过私人内容。
  const channelState = new Map();
  const privateHistoryCache = new Map();

  /**
   * v2.2.2：私人历史三态判定（含缓存）。
   * 缓存键包含事件数 / 最大 seq / 最大时间 / 私人事件数，避免"数量相同但内容已变"的误判；
   * 读取失败一律返回 unknown（调用方按"有私人历史"处理，fail-closed）。
   */
  function privateHistoryOf(agent) {
    const sessionId = agent?.session?.id ?? '';
    const snapshot = privateHistoryState(agent);
    if (!sessionId) return snapshot;
    const cached = privateHistoryCache.get(sessionId);
    if (cached && cached.signature === snapshot.signature) {
      // 同一签名但上次是 unknown（例如读取抛错）→ 不沿用"干净"结论。
      if (cached.state === HISTORY_STATE.UNKNOWN && snapshot.state !== HISTORY_STATE.UNKNOWN) return snapshot;
      return cached;
    }
    privateHistoryCache.set(sessionId, snapshot);
    return snapshot;
  }

  /** 判定当前（下一次）聊天请求的渠道。 */
  function chatGateOf(agent, selectionOverride) {
    const selection = selectionOverride ?? agentNextSelection(agent);
    const verdict = chatVerdict(selection);
    const sessionId = agent?.session?.id;
    if (sessionId) {
      const previous = channelState.get(sessionId) ?? {};
      channelState.set(sessionId, {
        ...previous,
        provider: verdict.provider || previous.provider || '',
        model: verdict.model || previous.model || '',
        allowed: verdict.allowed,
        verified: verdict.verified,
        reason: verdict.reason,
        checkedAt: new Date().toISOString(),
      });
    }
    return verdict;
  }

  // 工具侧统一门禁：所有读取私人记忆的工具都从这里过。
  channelGate = (exec, toolName) => {
    refreshConfig();
    // 非本工作区：交给工具自身的隔离检查给出原错误（不在这里换成渠道提示）。
    if (!isWorkspaceAgent(exec?.agent, config.privateWorkspace)) return { allowed: true, verified: true, reason: 'not-workspace' };
    const verdict = chatGateOf(exec?.agent);
    if (!verdict.allowed) {
      void retrievalLog.record({
        trigger: 'tool', tool: toolName, injected: false, selected: 0,
        degraded: true, errorCode: 'CHANNEL_NOT_ALLOWED', skippedReason: verdict.reason,
      }).catch(() => {});
    }
    return verdict;
  };

  /** 剥离本轮将要发送的插件私有消息（快照/召回）。 */
  function stripPrivateMessages(decision) {
    const messages = Array.isArray(decision?.messages) ? decision.messages : [];
    const kept = messages.filter((message) => !PRIVATE_MESSAGE_KINDS.includes(String(message?.source?.kind ?? '')));
    return { ...decision, messages: kept };
  }

  /** 清掉 inbox 里尚未被消费的插件私有消息。 */
  function clearPendingPrivate(agent) {
    for (const pending of (agent?.inbox?.nextStep ?? [])) {
      if (!PRIVATE_MESSAGE_KINDS.includes(String(pending?.source?.kind ?? ''))) continue;
      try { agent.inbox.remove?.(pending.id); } catch { /* 已被 claim */ }
    }
  }

  function channelDiagnostics() {
    const sessions = [...channelState.entries()].map(([sessionId, state]) => ({ sessionId, ...state }));
    return {
      allowlist: MEMORY_PROVIDER_ALLOWLIST,
      safeDefault: SAFE_MEMORY_ROUTE,
      background: routeState.current,
      sessions,
      blockedSessions: sessions.filter((item) => item.allowed === false && item.blockedAt).length,
      unverifiedSessions: sessions.filter((item) => item.verified === false).length,
    };
  }
  const core = new FloatingCore({
    memoryDir: config.memoryDir,
    maxItems: config.coreMaxItems,
    itemMaxBytes: config.coreItemMaxBytes,
    minSources: config.coreMinSources,
    overlapThreshold: config.coreOverlapThreshold,
    logger: ctx.logger,
  });
  await core.init();

  let lastRootAgent = null;
  let sessionQueryService = null;
  const curator = new CuratorService({
    store,
    config,
    privateWorkspace: config.privateWorkspace,
    logger: ctx.logger,
  });
  await curator.init();
  // v2.2.2：后台模型调用记录（provider/model/用途/状态/重试/用量，仅元数据）。
  curator.callLog = retrievalLog;

  /* -------------------- 2C-3：辅助检索接线 -------------------- */
  const assistedTurnState = new Map();
  const assistedShadowTasks = new Set();
  const assistedRouteState = { current: null };

  function assistedOptionsFromConfig(input = config) {
    return {
      triggerMode: input.assistedTriggerMode,
      poolMax: Number(input.assistedPoolMax ?? 12),
      maxSelect: Number(input.assistedMaxSelect ?? 12),
      timeoutMs: Number(input.assistedTimeoutMs ?? 5000),
      maxConcurrent: Number(input.assistedMaxConcurrent ?? 1),
      breakerThreshold: Number(input.assistedBreakerThreshold ?? 3),
      breakerCooldownMs: Number(input.assistedBreakerCooldownMs ?? 300000),
      maxOutputTokens: Number(input.assistedMaxOutputTokens ?? 1024),
      reasoningEffort: input.assistedReasoningEffort ?? 'off',
      vectorOnlyMin: Number(input.embeddingVectorOnlyMin ?? 0.62),
      minVectorSim: Number(input.embeddingMinSim ?? 0.30),
      minScore: Number(input.retrievalMinScore ?? 2),
      historyBoost: Number(input.retrievalHistoryBoost ?? 1.6),
      forgetSimilarityThreshold: Number(input.forgetSimilarityThreshold ?? 0.55),
      allowSuperseded: false,
    };
  }

  function tokenUsageOf(usage) {
    if (!usage || typeof usage !== 'object') {
      return { inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: null };
    }
    return {
      inputTokens: usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? null,
      outputTokens: usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? null,
      totalTokens: usage.totalTokens ?? usage.total_tokens ?? null,
      cacheReadTokens: usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? null,
    };
  }

  /**
   * 2C-3 模型适配器：复用 CuratorService.callLlm 的宿主 LLM 调用、白名单与日志，
   * 但显式使用辅助检索独立路由；失败绝不回退到其他供应商。
   */
  async function callAssistedModel(system, text, options = {}) {
    const verdict = resolveAssistedMemoryRoute(config);
    assistedRouteState.current = verdict.ok
      ? { ...verdict.route, allowlist: ASSISTED_PROVIDER_ALLOWLIST }
      : { provider: null, model: null, source: 'blocked', reason: verdict.reason, detail: verdict.detail };
    if (!verdict.ok) return { skipped: true, reason: verdict.reason };
    const shadow = config.assistedShadow === true;
    const request = curator.callLlm(
      system,
      text,
      Number(options.maxTokens ?? config.assistedMaxOutputTokens ?? 1024),
      options.purpose ?? 'memory-rerank',
      {
        singleAttempt: true,
        maxRequests: 1,
        reasoningEffort: options.reasoningEffort ?? config.assistedReasoningEffort ?? 'off',
        // 让 AssistedRetrieval 自身计时器先触发：超时语义统一归它，外层 signal 再中止底层调用。
        timeoutMs: Math.max(1000, Number(options.timeoutMs ?? config.assistedTimeoutMs ?? 5000) + 250),
        signal: options.signal,
        route: verdict.route,
        // 影子调用不写正式 llm_calls / 正式 LLM 计数；审计只进 assisted_log.jsonl。
        logCall: !shadow,
      },
    );
    const signal = options.signal;
    if (!signal) {
      const result = await request;
      return { ...(result ?? {}), usage: result?.tokenUsage ?? null };
    }
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(Object.assign(new Error('aborted'), { code: 'LLM_ABORTED' }));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // 即使底层 Provider 不配合 AbortSignal，调用方也能在超时/取消时立刻收回控制权；
      // 迟到结果只随底层 Promise 丢弃，不会进入注入路径。
      const result = await Promise.race([request, aborted]);
      return { ...(result ?? {}), usage: result?.tokenUsage ?? null };
    } finally {
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      void request?.catch?.(() => {});
    }
  }

  const assistedRetrieval = new AssistedRetrieval({
    ...DEFAULT_ASSISTED_OPTIONS,
    ...assistedOptionsFromConfig(config),
    callModel: callAssistedModel,
  });

  // v2.3.2：诊断写入生命周期。旧实例 dispose 后关闭写盘，避免覆盖新实例 runtime.json。
  let diagnosticsClosed = false;
  let diagnosticsWriteTimer = null;
  let notifyDiagnostics = () => {};
  function requestDiagnostics(delay = 0) {
    if (diagnosticsClosed) return;
    if (diagnosticsWriteTimer) return;
    diagnosticsWriteTimer = setTimeout(() => {
      diagnosticsWriteTimer = null;
      notifyDiagnostics();
    }, Math.max(0, Number(delay) || 0));
    diagnosticsWriteTimer.unref?.();
  }

  // v2.3.0：本地语义检索（stdio worker + 精确余弦索引）；关闭时零副作用。
  const embeddingClient = new EmbeddingClient(config, {
    logger: ctx.logger,
    onLifecycle: () => requestDiagnostics(0),
  });
  const vectorIndex = new VectorIndex({
    dir: path.join(config.memoryDir, 'vectors', String(config.embeddingModelTag ?? 'bge-m3-onnx-int8')),
    logger: ctx.logger,
    modelTag: String(config.embeddingModelTag ?? 'bge-m3-onnx-int8'),
    modelVersion: String(config.embeddingModelVersion ?? 'v1'),
    dim: Number(config.embeddingDim ?? 1024),
  });
  const vectorRetriever = new VectorRetriever({
    client: embeddingClient,
    index: vectorIndex,
    logger: ctx.logger,
    minSim: Number(config.embeddingMinSim ?? 0.30),
    topK: Number(config.embeddingTopK ?? 30),
    vectorOnlyMin: Number(config.embeddingVectorOnlyMin ?? 0.62),
    batchSize: Number(config.embeddingBatchSize ?? 16),
    onChanged: () => requestDiagnostics(50),
    // 召回前回查真实来源：存在性 / 删除状态 / 内容哈希（旧索引不得泄露已删除内容）
    validate: (source, id, corpus) => {
      try {
        if (source === 'active' || source === 'archive') {
          const list = source === 'active' ? recentActiveCache : recentArchiveCache;
          const entry = (list ?? []).find((item) => item.id === id);
          if (!entry) return null;
          if (String(entry.status ?? 'active') === 'deleted') return null;
          const text = vectorTextOf('entry', entry);
          return { hash: contentHashOf(text), text, status: entry.status ?? 'active' };
        }
        if (source === 'core') {
          const item = core.list().find((row) => row.id === id);
          if (!item) return null;
          const text = vectorTextOf('core', item);
          return { hash: contentHashOf(text), text, status: 'current' };
        }
        if (source === 'memoir') {
          // 校验同一次查询的原文快照，向量计算期间发生写入则放弃旧命中。
          if (corpus?.memoirRevision !== memoir.revision || !config.memoirEnabled || !config.deepMemoirEnabled) return null;
          const item = corpus.memoirById.get(id);
          if (!item) return null;
          const text = vectorTextOf('memoir', item);
          return { hash: contentHashOf(text), text, status: 'historical' };
        }
        if (source === 'summary') {
          const section = (vectorSummarySections ?? []).find((row) => row.id === id);
          if (!section) return null;
          return { hash: contentHashOf(section.text), text: section.text, status: 'current' };
        }
      } catch {
        return null;
      }
      return null;
    },
  });
  // 语料缓存引用（供 validate 用），由 memoryCorpus() 维护
  const recentActiveCache = [];
  const recentArchiveCache = [];
  let vectorSummarySections = [];
  let vectorSyncTimer = null;
  let vectorSyncRunning = false;
  let vectorSyncRequested = false;
  let vectorRebuildActive = false;
  // 初始化/降级/恢复可观测字段（只含时间与原因，不含正文）
  let vectorReadyAt = null;
  let vectorLastDegradedAt = null;
  let vectorLastDegradedReason = '';

  /** 统一"被向量化的文本"，validate 与索引必须完全一致。 */
  function vectorTextOf(kind, item) {
    if (kind === 'entry') return `${item.summary ?? ''}\n${item.content ?? ''}`.trim();
    if (kind === 'core') return `${item.title ?? ''}\n${item.body ?? ''}`.trim();
    if (kind === 'memoir') return [item.title, item.background, item.course, item.followup, item.quote].filter(Boolean).join('\n');
    return String(item?.text ?? '');
  }

  /** 从语料收集所有应被索引的条目（活跃/冷库/回忆录/核心/摘要小节）。 */
  function collectVectorItems(corpus) {
    const items = [];
    const push = (source, id, text, status) => {
      const value = String(text ?? '').trim();
      if (!id || !value) return;
      items.push({ source, id, text: value, hash: contentHashOf(value), status });
    };
    for (const entry of corpus.entries ?? []) push('active', entry.id, vectorTextOf('entry', entry), 'current');
    for (const entry of corpus.archived ?? []) push('archive', entry.id, vectorTextOf('entry', entry), 'current');
    const sections = [];
    for (const section of splitSummarySections(String(corpus.summaryText ?? ''))) {
      const id = `summary:${sha256(section.title).slice(0, 8)}`;
      sections.push({ id, text: section.text, title: section.title });
      push('summary', id, section.text, 'current');
    }
    vectorSummarySections = sections;
    for (const item of corpus.memoir ?? []) push('memoir', item.id, vectorTextOf('memoir', item), 'historical');
    for (const item of corpus.core ?? []) push('core', item.id, vectorTextOf('core', item), 'current');
    return items;
  }

  function vectorItemsFingerprint(items) {
    const hash = createHash('sha256');
    for (const item of [...items].sort((a, b) => `${a.source}:${a.id}`.localeCompare(`${b.source}:${b.id}`))) {
      hash.update(`${item.source}\0${item.id}\0${item.hash}\0${item.status ?? ''}\n`);
    }
    return hash.digest('hex');
  }

  /** 摘要按 "## " 小节切分（与 unified.js 的切法一致）。 */
  function splitSummarySections(text) {
    const source = String(text ?? '').trim();
    if (!source) return [];
    const out = [];
    let current = { title: '', lines: [] };
    for (const line of source.split('\n')) {
      const heading = /^##\s+(.+?)\s*$/.exec(line);
      if (heading) {
        if (current.title || current.lines.some((row) => row.trim())) out.push(current);
        current = { title: heading[1], lines: [] };
        continue;
      }
      current.lines.push(line);
    }
    if (current.title || current.lines.some((row) => row.trim())) out.push(current);
    return out
      .map((row) => ({ title: row.title || '未命名小节', text: row.lines.join('\n').trim() }))
      .filter((row) => row.text);
  }

  /** 记忆变化后延迟同步向量索引（合并抖动，不阻塞聊天）。 */
  function scheduleVectorSync() {
    if (config.embeddingEnabled !== true) return;
    if (vectorSyncTimer) return;
    vectorSyncTimer = setTimeout(() => {
      vectorSyncTimer = null;
      void syncVectorIndex().catch(() => {});
    }, 1500);
    vectorSyncTimer.unref?.();
  }

  /**
   * 增量同步 + 最终对账。
   * - 重建期间只记“需要再同步”，绝不向未加载索引写入/删除；
   * - 以 source+id+contentHash+status 对比，删除/归档旧键必须 remove；
   * - 每轮 drain 后重新读取当前源，检测对账窗口内再次发生的变化，直到稳定或再次排队。
   */
  async function syncVectorIndex(options = {}) {
    if (config.embeddingEnabled !== true) return { skipped: 'disabled' };
    if (vectorSyncRunning) {
      vectorSyncRequested = true;
      return { skipped: 'running' };
    }
    if (vectorRebuildActive || vectorIndex.loaded !== true) {
      if (vectorRebuildActive) vectorSyncRequested = true;
      return { skipped: vectorRebuildActive ? 'rebuilding' : 'index-not-ready' };
    }
    vectorSyncRunning = true;
    let last = null;
    try {
      const passes = Math.max(1, Number(options.maxPasses ?? 8));
      for (let pass = 1; pass <= passes; pass += 1) {
        vectorSyncRequested = false;
        const corpus = await memoryCorpus();
        const items = collectVectorItems(corpus);
        const fingerprint = vectorItemsFingerprint(items);
        const live = new Set(items.map((item) => `${item.source}:${item.id}`));
        const known = new Set();
        let queued = 0;
        for (const row of vectorIndex.chunks.values()) {
          const key = `${row.source}:${row.id}`;
          if (known.has(key)) continue;
          known.add(key);
          if (!live.has(key)) {
            vectorRetriever.enqueue({ op: 'remove', source: row.source, id: row.id });
            queued += 1;
          }
        }
        for (const item of items) {
          if (vectorIndex.has(item.source, item.id, item.hash, item.status)) continue;
          vectorRetriever.enqueue({ op: 'upsert', ...item });
          queued += 1;
        }
        // 这里对账是后台维护任务：一次处理完整队列，批次仍受 embeddingBatchSize 限制。
        const drained = await vectorRetriever.drain(Number.MAX_SAFE_INTEGER);
        await vectorIndex.save();
        const afterItems = collectVectorItems(await memoryCorpus());
        const afterFingerprint = vectorItemsFingerprint(afterItems);
        const liveAfter = new Set(afterItems.map((item) => `${item.source}:${item.id}`));
        const missingAfter = afterItems.filter((item) => !vectorIndex.has(item.source, item.id, item.hash, item.status)).length;
        const extraAfter = [...new Set([...vectorIndex.chunks.values()].map((row) => `${row.source}:${row.id}`))]
          .filter((key) => !liveAfter.has(key)).length;
        last = {
          items: items.length,
          queued,
          pass,
          drained,
          missingAfter,
          extraAfter,
          fingerprint: afterFingerprint,
        };
        // 源在 drain/对账期间又变了，或仍有未写入/多余项：继续对账；最多 maxPasses 后留给定时器。
        if (vectorSyncRequested || afterFingerprint !== fingerprint || missingAfter > 0 || extraAfter > 0) {
          vectorSyncRequested = true;
          continue;
        }
        break;
      }
      return last ?? { items: 0, queued: 0, skipped: 'empty' };
    } finally {
      vectorSyncRunning = false;
      if (vectorSyncRequested) scheduleVectorSync();
      requestDiagnostics(50);
    }
  }
  const dreaming = new DreamingService({
    store,
    core,
    curator,
    config,
    logger: ctx.logger,
  });
  await dreaming.init();
  // 2.4.2：Dreaming 的重要经历提名改为持久化队列，由长期综合在下次运行时消费（见 Curator._resolvePromotions）。
  curator.nominations = dreaming;
  // v2.1：共同回忆录（独立于画像与摘要的叙事层）
  const memoir = new MemoirStore({
    memoryDir: config.memoryDir,
    onChanged: () => { invalidateCorpus(); scheduleVectorSync(); },
    itemMaxBytes: config.memoirItemMaxBytes,
    logger: ctx.logger,
  });
  await memoir.init();
  // v2.1：深度记忆（增量深度提取 + 周期整合），复用 Curator 的模型路由与重试。
  const deep = new DeepMemoryService({
    store,
    memoir,
    curator,
    config,
    logger: ctx.logger,
    privateWorkspace: config.privateWorkspace,
  });
  await deep.init();
  // 2.4.2：周期整合批次用现有本地向量检索找相关旧记忆（不可用时 deepmem 自行退回关键词检索）。
  deep.retriever = vectorRetriever;

  /**
   * 统一的后台记忆模型路由解析。
   *
   * 只接受白名单 memoryModelProvider/memoryModel；未配置时使用安全默认值
   * deepseek-account/deepseek-flash/low，配置异常时安全暂停。
   * 不读取 DSH 默认模型或任何会话的模型选择。
   * 返回 {provider, model, reasoningEffort?, source}；source 用于诊断与报告。
   */
  function resolveMemoryRoute() {
    // v2.2.1：后台记忆模型只走白名单渠道；未配置 = 安全默认值；配置异常 = 安全暂停。
    // 注意：这里**不再**读取 DSH 全局默认模型，因此不会回退到 qwe 或其它供应商。
    const verdict = resolveMemoryRouteSafe(config);
    routeState.current = verdict.ok
      ? { provider: verdict.route.provider, model: verdict.route.model, reasoningEffort: verdict.route.reasoningEffort ?? null, source: verdict.route.source }
      : { provider: null, model: null, reasoningEffort: null, source: 'blocked', reason: verdict.reason, detail: verdict.detail };
    if (!verdict.ok) {
      if (!routeState.warned) {
        routeState.warned = true;
        logWarn(ctx, `记忆模型渠道不可用，后台记忆任务已暂停：${verdict.detail}`);
      }
      // v2.2.1：把原因传给 Curator，跳过的调用会带上它，便于状态接口与诊断定位。
      curator.routeIssue = { reason: verdict.reason, detail: verdict.detail };
      return null;
    }
    curator.routeIssue = null;
    return verdict.route;
  }

  // 诊断用的路由快照（refreshCurator 会在 apply 早期被调用，不能直接引用后面的 diagnostics 常量）。
  const routeState = { current: null, warned: false };

  function refreshCurator() {
    curator.config = { ...config };
    curator.privateWorkspace = config.privateWorkspace;
    try {
      curator.llm = ctx.get?.('llm') ?? curator.llm;
    } catch {
      // llm 服务未就绪时保持为空，后续事件再刷新。
    }
    // 每次后台调用都会重新解析（routeProvider），这里只做一次快照供状态展示。
    // routeState 由 resolveMemoryRoute() 自己维护（含 blocked 原因），不要在这里覆盖成 null。
    const route = resolveMemoryRoute();
    curator.route = route;
    curator.routeProvider = resolveMemoryRoute;
    if (route && config.memoryModelProvider && config.memoryModel) {
      logWarn(ctx, `记忆后台模型使用白名单渠道 ${route.provider}/${route.model}（与 DSH 默认模型无关）`);
    } else if (!route) {
      logWarn(ctx, `记忆后台模型渠道被暂停：${curator.routeIssue?.detail ?? 'unknown'}`);
    }
    // Dreaming 复用 Curator 的模型路由与重试逻辑。
    dreaming.config = { ...config };
    dreaming.llm = curator.llm;
    dreaming.route = route;
    // 深度记忆同样复用 Curator 的 callLlm（含路由、超时与重试）。
    deep.config = { ...config };
    deep.curator = curator;
    deep.sessionQuery = curator.sessionQuery ?? deep.sessionQuery;
    deep.privateWorkspace = config.privateWorkspace;
    const assistedVerdict = resolveAssistedMemoryRoute(config);
    assistedRouteState.current = assistedVerdict.ok
      ? { ...assistedVerdict.route, allowlist: ASSISTED_PROVIDER_ALLOWLIST }
      : { provider: null, model: null, source: 'blocked', reason: assistedVerdict.reason, detail: assistedVerdict.detail };
  }
  refreshCurator();

  ctx.effect(() => () => {
    void curator.close();
    void dreaming.close();
    if (deepTimer) clearTimeout(deepTimer);
    // v2.1.2：清理启动诊断定时器，避免 dispose/HMR 后旧实例再次覆写 runtime.json。
    diagnosticsClosed = true;
    notifyDiagnostics = () => {};
    if (diagnosticsWriteTimer) clearTimeout(diagnosticsWriteTimer);
    if (diagnosticsTimer) clearTimeout(diagnosticsTimer);
    // v2.2.1：卸载后工具门禁回到"未授权"默认，避免旧实例的闭包被继续使用。
    channelGate = null;
    // v2.3.0：只关闭自己创建的 worker，并把索引落盘；不触碰其它 Python 进程。
    if (vectorSyncTimer) clearTimeout(vectorSyncTimer);
    void vectorIndex.save().catch(() => {});
    void embeddingClient.release('dispose').catch(() => {});
    void deep.close();
    return Promise.all([store.close(), usage.close(), core.close()]);
  }, 'dsh-memory-feiyu.store');

  // 启动诊断：设置页接口是否注册成功，写进记忆目录供排查（不含任何记忆内容）。
  const diagnostics = {
    startedAt: new Date().toISOString(),
    packageVersion: PACKAGE_VERSION,
    status: 'running',
    sourceHash: '',
    injectAvailable: typeof ctx.inject === 'function',
    webServerInjected: false,
    auth: 'pending',
    tools: 0,
    curatorAvailable: false,
    curatorEnabled: config.curatorEnabled === true,
    curatorBackfill: config.curatorBackfill === true,
    longTermMode: config.longTermMode ?? 'off',
    coreEnabled: config.coreEnabled !== false,
    dreamingEnabled: config.dreamingEnabled !== false,
    coreCount: 0,
    usageTracked: 0,
    archiveCount: 0,
    deepEnabled: config.deepEnabled !== false,
    deepIncrementalEnabled: config.deepIncrementalEnabled !== false,
    deepConsolidationEnabled: config.deepConsolidationEnabled !== false,
    memoirEnabled: config.memoirEnabled !== false,
    retrievalEnabled: config.retrievalEnabled !== false,
    route: routeState.current,
    routes: 0,
    errors: [],
    retrieval: null,
    applyCompleted: false,
  };
  try {
    const hash = createHash('sha256');
    // v2.2：把新增模块也纳入源码哈希，否则运行时无法发现新模块的漂移。
    // v2C-2：辅助检索模块纳入源码哈希（26 个模块），2C 接线后 runtime.sourceHash 即可追踪其漂移。
    for (const file of ['store.js', 'index.js', 'injection.js', 'feiyu.js', 'curator.js', 'dreaming.js', 'core.js', 'usage.js', 'activity.js', 'summary.js', 'long-term.js', 'config.js', 'search.js', 'text.js', 'taxonomy.js', 'lifecycle.js', 'memoir.js', 'diary.js', 'deepmem.js', 'retrieval.js', 'unified.js', 'retrieval-log.js', 'channel-guard.js', 'embedding/client.js', 'embedding/index-store.js', 'embedding/retriever.js', 'embedding/fusion.js', 'assisted-retrieval.js']) {
      hash.update(await fs.readFile(new URL(`./${file}`, import.meta.url), 'utf8'));
    }
    diagnostics.sourceHash = hash.digest('hex');
  } catch {
    diagnostics.sourceHash = 'unavailable';
  }
  const runtimeFile = path.join(config.memoryDir, 'runtime.json');
  // 诊断写入串行化：多次 fire-and-forget 写同一文件时，最后一次必须真正是最后一次，
  // 否则并发写会让 runtime.json 停在旧的 status（排查时误判为"还在启动"）。
  let diagnosticsWriteChain = Promise.resolve();
  const writeDiagnostics = () => {
    diagnosticsWriteChain = diagnosticsWriteChain
      .then(async () => {
        if (diagnosticsClosed) return;
        await fs.mkdir(path.dirname(runtimeFile), { recursive: true });
        // v2.2.2：每次落盘前刷新检索/调用计数，避免把启动快照当成实时状态。
        if (diagnostics.retrieval && typeof retrievalLog?.counters === 'object') {
          const c = retrievalLog.counters;
          diagnostics.retrieval.counters = {
            runs: c.runs,
            candidatesCollected: c.candidatesCollected,
            candidatesKept: c.candidatesKept,
            injected: c.injected,
            injectedItems: c.injectedItems,
            injectedBytes: c.injectedBytes,
            injectedTokens: c.injectedTokens,
            toolCalls: c.toolCalls,
            toolReturns: c.toolReturns,
            userMentions: c.userMentions,
            assistantCitations: c.assistantCitations,
            archiveSelected: c.archiveSelected,
            snapshots: c.snapshots,
            snapshotBytes: c.snapshotBytes,
            snapshotTokens: c.snapshotTokens,
            updates: c.updates,
            updateBytes: c.updateBytes,
            updateTokens: c.updateTokens,
            llmCalls: c.llmCalls,
            llmFailed: c.llmFailed,
            llmUsageKnown: c.llmUsageKnown,
            llmTokens: c.llmTokens,
            degraded: c.degraded,
            errors: c.errors,
            countersAt: c.countersAt,
          };
          diagnostics.retrieval.funnel = {
            queries: c.autoQueries,
            results: c.autoResults,
            candidates: c.autoCandidates,
            kept: c.autoKept,
            rendered: c.autoRendered,
            renderedItems: c.autoRenderItems,
            renderedTokens: c.autoRenderTokens,
            queued: c.autoQueued,
            queuedItems: c.autoQueuedItems,
            queuedTokens: c.autoQueuedTokens,
            // 插件只能证明消息已写入本步 decision；模型请求消费不可在插件侧观测。
            requestConsumed: 'unknown',
          };
        }
        // 2C-3：辅助检索健康状态（计数、熔断、在途）每次落盘前刷新。
        if (diagnostics.assisted) {
          try { diagnostics.assisted.health = assistedRetrieval.health(); } catch { /* 忽略 */ }
        }
        // v2.3.1：embedding 状态也在每次落盘前从真实对象刷新，
        // 避免出现"索引已载入/worker 已用过，runtime.json 仍写 absent、spawns=0"。
        if (diagnostics.embedding) {
          try {
            diagnostics.embedding = {
              ...diagnostics.embedding,
              ...embeddingClient.diagnostics(),
              index: { ...vectorIndex.status },
              retriever: vectorRetriever.diagnostics(),
              readiness: {
                readyAt: vectorReadyAt,
                lastDegradedAt: vectorLastDegradedAt,
                lastDegradedReason: vectorLastDegradedReason,
                rebuilding: vectorRebuildActive,
                syncRunning: vectorSyncRunning,
                syncRequested: vectorSyncRequested,
              },
            };
          } catch {
            // 诊断失败不影响记忆功能
          }
        }
        await fs.writeFile(runtimeFile, `${JSON.stringify(diagnostics, null, 2)}\n`, 'utf8');
      })
      .catch(() => {
        // 诊断写盘失败不影响记忆功能。
      });
    return diagnosticsWriteChain;
  };
  notifyDiagnostics = () => {
    // apply 完成前不覆盖启动诊断；结束时由 applyInner 统一写入完整状态。
    if (!diagnosticsClosed && diagnostics.applyCompleted) void writeDiagnostics();
  };
  const diagnosticsTimer = setTimeout(() => { void writeDiagnostics(); }, 6000);
  diagnosticsTimer.unref?.();

  // 关闭 Settings 的自动生成表单；记忆页由本插件自己提供。
  ctx.inject?.(['settings'], (settingsCtx) => {
    settingsCtx.effect(
      () => settingsCtx.settings.configure({ auto: false }, ctx.fiber),
      'dsh-memory-feiyu.settings',
    );
  });

  /** 重新读取设置页写入的 volatile 字段，并同步可变的存储上限。 */
  function refreshConfig() {
    try {
      const next = readConfig(rawConfig);
      config = next;
      store.maxActiveMemories = next.maxActiveMemories;
      store.keepSummaryVersions = next.keepSummaryVersions;
      store.usageHalfLifeDays = next.usageHalfLifeDays;
      store.activityGraceHours = next.activityGraceHours;
      store.hitStatsMode = next.hitStatsMode;
      usage.dailyHitCap = next.usageDailyHitCap;
      core.maxItems = next.coreMaxItems;
      core.itemMaxBytes = next.coreItemMaxBytes;
      core.minSources = next.coreMinSources;
      core.overlapThreshold = next.coreOverlapThreshold;
      memoir.itemMaxBytes = next.memoirItemMaxBytes;
      assistedRetrieval.options = { ...DEFAULT_ASSISTED_OPTIONS, ...assistedOptionsFromConfig(next) };
      refreshCurator();
    } catch (error) {
      logWarn(ctx, '设置值无效，继续使用上一次有效配置', error);
    }
    return config;
  }

  const workspaceOnly = ({ agent }) => isRootWorkspaceAgent(agent, config.privateWorkspace);

  function assertToolAccess(agent) {
    if (!isWorkspaceAgent(agent, config.privateWorkspace)) {
      throw new Error('该记忆工具只在私人工作区可用');
    }
    if (!isRootWorkspaceAgent(agent, config.privateWorkspace)) {
      throw new Error('该记忆工具只允许私人工作区的根会话使用；子代理不得读写长期记忆');
    }
  }

  async function resolveContextWindow(agent) {
    try {
      const selection = agent?.model?.current?.();
      if (!selection?.provider || !selection?.model) return undefined;
      const llm = ctx.get?.('llm');
      if (!llm?.resolveModelInfo) return undefined;
      const info = await llm.resolveModelInfo(selection.provider, selection.model);
      return info?.context?.contextWindow;
    } catch (error) {
      logWarn(ctx, '读取模型上下文窗口失败，使用 8192 tokens 回退', error);
      return undefined;
    }
  }

  /**
   * 注入时再次过滤已删除短期记忆支持的长期 claim。
   * 即使磁盘清洗失败，也不会把“只由被删记忆支持的事实”送进模型。
   */
  function filterSummaryForInjection(summary, deletedEntries) {
    if (!summary) return { text: summary, omittedLines: 0 };
    const scrubbed = scrubSummaryForDeleted(summary, (deletedEntries ?? []).map((entry) => entry.id), deletedEntries);
    if (scrubbed.removedLines === 0) return { text: summary, omittedLines: 0 };
    return {
      text: `${scrubbed.text}\n\n（长期记忆中有 ${scrubbed.removedLines} 条仅由已删除短期记忆支持的 claim，已从本次注入中排除）`.trim(),
      omittedLines: scrubbed.removedLines,
    };
  }

  /** v2.0：当前要注入的浮动核心条目（关闭时不注入）。 */
  function coreItemsForInjection() {
    if (config.coreEnabled === false) return [];
    return core.list();
  }

  async function snapshotFor(agent) {
    refreshConfig();
    const [globalSummary, workspaceSummary, entries, deleted, contextWindow] = await Promise.all([
      store.readGlobalSummary(),
      store.readSummary(),
      store.listActive(),
      store.listDeleted(),
      resolveContextWindow(agent),
    ]);
    const filtered = filterSummaryForInjection(workspaceSummary, deleted);
    return buildSnapshot({
      globalSummary,
      workspaceSummary: filtered.text,
      entries,
      coreItems: coreItemsForInjection(),
      contextWindow,
      config,
    });
  }

  /* -------------------- v2.0 有效命中：只认“真的被用到的引用” -------------------- */

  // 每次工具检索先登记候选；轮末只有助手回复里真正引用了它，才计一次有效命中。
  // 自动注入、未使用的搜索结果、Curator/Dreaming 的整理扫描都不会进入这里。
  const hitCandidates = new Map();

  function registerHitCandidates(agent, ids) {
    const sessionId = agent?.session?.id;
    if (!sessionId) return;
    const list = (ids ?? []).filter((id) => /^mem-[0-9a-f]{8}$/.test(String(id)));
    if (list.length === 0) return;
    const bucket = hitCandidates.get(sessionId) ?? new Map();
    const now = Date.now();
    for (const id of list) bucket.set(id, { at: now });
    while (bucket.size > 80) bucket.delete(bucket.keys().next().value);
    hitCandidates.set(sessionId, bucket);
  }

  function assistantTextForTurn(agent, turn) {
    try {
      const events = agent?.session?.snapshotEvents?.() ?? [];
      const chunks = [];
      for (const event of events) {
        if (event?.type !== 'assistant/message') continue;
        const eventTurn = Number(event?.data?.turn);
        if (Number.isInteger(turn) && Number.isInteger(eventTurn) && eventTurn !== turn) continue;
        const content = event?.data?.message?.content;
        if (typeof content === 'string') chunks.push(content);
        else if (Array.isArray(content)) {
          chunks.push(content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n'));
        }
      }
      return chunks.join('\n');
    } catch {
      return '';
    }
  }

  function citesMemory(text, entry) {
    if (!text || !entry) return false;
    const haystack = String(text);
    if (haystack.includes(entry.id)) return true;
    // 容忍 "mem 1234abcd" / 大小写 / 连字符等写法差异。
    const squeezed = haystack.toLowerCase().replace(/[\s_\-—－]/g, '');
    const idBody = entry.id.replace(/^mem-/, '');
    if (squeezed.includes(`mem${idBody}`)) return true;
    if (entry.quote && entry.quote.length >= 8 && haystack.includes(entry.quote)) return true;
    const summary = String(entry.summary ?? '').replace(/\s+/g, ' ').trim();
    if (summary.length >= 12 && haystack.replace(/\s+/g, ' ').includes(summary)) return true;
    return false;
  }

  /** 该轮用户自己的发言（不含插件注入的记忆快照）。 */
  function userTextForTurn(agent, turn) {
    try {
      const events = agent?.session?.snapshotEvents?.() ?? [];
      const chunks = [];
      for (const event of events) {
        if (event?.type !== 'user/message') continue;
        const eventTurn = Number(event?.data?.turn);
        if (Number.isInteger(turn) && Number.isInteger(eventTurn) && eventTurn !== turn) continue;
        const message = event?.data?.message;
        if (message?.source?.kind === MEMORY_SOURCE_KIND) continue;
        if (message?.source?.kind === RECALL_SOURCE_KIND) continue;
        chunks.push(memoryText(message));
      }
      return chunks.join('\n');
    } catch {
      return '';
    }
  }

  /** 轮末结算：助手引用或用户再次提及，都算这一轮"真的用到了"这条记忆。 */
  async function settleHits(agent, turn) {
    const sessionId = agent?.session?.id;
    if (!sessionId) return { counted: 0 };
    const bucket = hitCandidates.get(sessionId);
    if (!bucket || bucket.size === 0) return { counted: 0 };
    hitCandidates.delete(sessionId);
    const assistantText = assistantTextForTurn(agent, turn);
    const userText = userTextForTurn(agent, turn);
    if (!assistantText && !userText) return { counted: 0 };
    let entries;
    try {
      // 冷库里的记忆也可能被回忆并引用，所以两个层都要看。
      entries = await store.listAll(true, true);
    } catch (error) {
      logWarn(ctx, '读取短期记忆失败，本轮有效命中未记录', error);
      return { counted: 0 };
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    let counted = 0;
    const reasons = { assistant: 0, user: 0, both: 0 };
    for (const id of bucket.keys()) {
      const entry = byId.get(id);
      if (!entry) continue;
      const fromAssistant = citesMemory(assistantText, entry);
      const fromUser = citesMemory(userText, entry);
      if (!fromAssistant && !fromUser) continue;
      const reason = fromAssistant && fromUser ? 'both' : fromAssistant ? 'assistant' : 'user';
      try {
        const result = await usage.recordHit(id, { sessionId, turn: Number(turn) || 0, reason });
        if (result.counted) { counted += 1; reasons[reason] += 1; }
      } catch (error) {
        logWarn(ctx, '有效命中写入失败', error);
      }
    }
    // v2.2：回答引用单独计数（与"候选命中/自动注入/工具读取"区分），并区分助手引用与用户复述。
    for (const [reason, n] of Object.entries(reasons)) {
      if (n > 0) retrievalLog.noteCited(n, reason);
    }
    return { counted };
  }

  function memoryText(message) {
    const parts = Array.isArray(message?.content) ? message.content : [];
    return parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
  }

  function pendingMemoryMessages(agent) {
    return (agent?.inbox?.nextStep ?? []).filter((message) => message?.source?.kind === MEMORY_SOURCE_KIND);
  }

  /**
   * 判断某个压缩恢复快照是否已经进入模型可见历史。
   * 优先用本次压缩 ID 精确匹配；没有 ID 时要求快照位于最近一次 compression 标记之后，
   * 或本身就是最近一条记忆消息，不能用更早压缩留下的旧恢复快照误判。
   */
  function hasPostCompactionRecovery(messages, info = null) {
    const list = Array.isArray(messages) ? messages : [];
    const isRecovery = (message) => message?.source?.kind === MEMORY_SOURCE_KIND
      && message.source.form === 'snapshot'
      && message.source.reason === 'post-compaction';
    const compactionId = String(info?.compactionId ?? '');
    if (compactionId && list.some((message) => isRecovery(message) && message.source.compactionId === compactionId)) {
      return true;
    }
    let lastMarker = -1;
    for (let index = 0; index < list.length; index += 1) {
      const markerKind = list[index]?.source?.kind;
      if (markerKind === 'compaction' || markerKind === 'compact-checkpoint') lastMarker = index;
    }
    if (lastMarker >= 0) return list.slice(lastMarker + 1).some(isRecovery);
    return isRecovery(lastMemorySync(list)?.message);
  }

  function clearPendingMemoryMessages(agent) {
    for (const message of pendingMemoryMessages(agent)) {
      try { agent?.inbox?.remove?.(message.id); } catch { /* 已被 claim */ }
    }
  }

  /** 会话里是否有真实用户/助手对话；仅有待注入记忆的空会话不做后台广播。 */
  function hasHumanConversation(messages) {
    return (messages ?? []).some((message) => {
      if (message?.role !== 'user' && message?.role !== 'assistant') return false;
      const kind = message?.source?.kind;
      return kind !== MEMORY_SOURCE_KIND && kind !== RECALL_SOURCE_KIND && kind !== 'feiyu-channel-notice';
    });
  }

  function sameSyncMap(left, right) {
    const a = left && typeof left === 'object' ? left : {};
    const b = right && typeof right === 'object' ? right : {};
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => a[key] === b[key]);
  }

  async function desiredMemoryUpdate(agent, messages, options = {}) {
    const [globalSummary, workspaceSummary, entries, deleted, archived, contextWindow] = await Promise.all([
      store.readGlobalSummary(),
      store.readSummary(),
      store.listActive(),
      store.listDeleted(),
      store.listArchived(),
      resolveContextWindow(agent),
    ]);
    const coreItems = coreItemsForInjection();
    const filtered = filterSummaryForInjection(workspaceSummary, deleted);
    const currentEntries = entriesSyncState(entries);
    const summaryHash = sha256(filtered.text);
    const summarySections = splitLongTermSummarySections(filtered.text);
    const currentSummarySections = longTermSummarySectionsState(summarySections);
    const coreHash = sha256(JSON.stringify(coreItems.map((item) => [item.id, item.title, item.body, item.sources, item.pinned])));
    const currentCore = Object.fromEntries(coreItems.map((item) => [item.id, sha256(JSON.stringify([item.title, item.body, item.sources, item.pinned]))]));
    const deletedById = new Map(deleted.map((entry) => [entry.id, entry]));
    const archivedById = new Map((archived ?? []).filter((entry) => entry.status !== 'deleted').map((entry) => [entry.id, entry]));
    const currentInactiveState = (id) => {
      if (deletedById.has(id)) return 'deleted';
      if (archivedById.has(id)) return 'archived';
      return 'removed';
    };
    // 只有真正需要完整快照时才构建（首轮/无基线/强制恢复/无法表达增量）。
    // 普通增量轮不再反复序列化 500 条索引和整份摘要。
    const buildSnapshotState = (carryBaseline = null) => {
      const snapshot = buildSnapshot({
        globalSummary,
        workspaceSummary: filtered.text,
        entries,
        coreItems,
        contextWindow,
        config,
      });
      // 快照在模型上下文极小时可能截断摘要/索引/核心；基线只记录真正出现在快照里的部分。
      const visibleSummary = snapshot.visible?.workspaceSummary ?? filtered.text;
      const visibleSummarySections = splitLongTermSummarySections(visibleSummary);
      const visibleSummaryState = longTermSummarySectionsState(visibleSummarySections);
      const visibleEntryIds = new Set(Array.isArray(snapshot.visible?.entryIds)
        ? snapshot.visible.entryIds
        : entries.map((entry) => entry.id));
      const visibleEntries = entriesSyncState(entries.filter((entry) => visibleEntryIds.has(entry.id)));
      const visibleCoreIds = new Set(Array.isArray(snapshot.visible?.coreIds)
        ? snapshot.visible.coreIds
        : coreItems.map((item) => item.id));
      const visibleCore = Object.fromEntries(coreItems
        .filter((item) => visibleCoreIds.has(item.id))
        .map((item) => [item.id, currentCore[item.id]]));
      const visibleCoreStateHash = sha256(JSON.stringify(Object.entries(visibleCore).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
      // 压缩恢复（或极端更新回退）会重建完整快照，但模型此前见过的归档/删除状态不能丢：
      // 沿用旧基线的 inactive，并把“旧活跃、当前已不在活跃层”的 ID 补入，供后续遗忘通知使用。
      const carriedInactive = {};
      if (carryBaseline && carryBaseline.inactive && typeof carryBaseline.inactive === 'object' && !Array.isArray(carryBaseline.inactive)) {
        for (const [id, previousKind] of Object.entries(carryBaseline.inactive)) {
          if (currentEntries[id]) continue;
          carriedInactive[id] = previousKind;
        }
      }
      if (carryBaseline && carryBaseline.entries && typeof carryBaseline.entries === 'object' && !Array.isArray(carryBaseline.entries)) {
        for (const id of Object.keys(carryBaseline.entries)) {
          if (currentEntries[id]) {
            delete carriedInactive[id];
            continue;
          }
          if (!carriedInactive[id]) carriedInactive[id] = currentInactiveState(id);
        }
      }
      // 真实 DSH 的 context-overflow/manual compaction 可能把旧消息全部替换成一个 compact-checkpoint，
      // 会话历史里不再剩任何旧 sync 基线。此时从当前 archive 重新建立“已归档”追踪，
      // 保证之后遗忘这些条目时旧会话仍能收到失效通知。
      if (!carryBaseline && options.forceFull === true && options.reason === 'post-compaction') {
        for (const id of archivedById.keys()) {
          if (!currentEntries[id]) carriedInactive[id] = 'archived';
        }
      }
      const snapshotSync = {
        v: 3,
        summaryHash: sha256(visibleSummary),
        summaryHashMode: 'sections',
        summarySections: visibleSummaryState,
        summaryStateHash: longTermSummarySectionsStateHash(visibleSummaryState),
        entries: visibleEntries,
        // 完整快照不包含归档/删除视图；carryBaseline 仅用于压缩恢复时保留已见过的非活跃状态。
        inactive: carriedInactive,
        coreHash: sha256(JSON.stringify(coreItems
          .filter((item) => visibleCoreIds.has(item.id))
          .map((item) => [item.id, item.title, item.body, item.sources, item.pinned]))),
        core: visibleCore,
        coreStateHash: visibleCoreStateHash,
      };
      return { snapshot, snapshotSync };
    };

    // ① 同步基线只认宿主已写回会话历史、或当前 decision 里实际携带并即将发送的记忆消息。
    // inbox 中尚未被 claim 的 pending，以及上一次 pre-step 失败后残留的内存 step 状态，
    // 都不能冒充“模型已经收到”。宿主写回失败时重试必须重新生成完整快照/增量。
    const baseline = lastMemorySync(messages)?.sync ?? null;
    const baselineValid = baseline && typeof baseline === 'object' && !Array.isArray(baseline)
      && baseline.entries && typeof baseline.entries === 'object' && !Array.isArray(baseline.entries);
    if (!baselineValid || options.forceFull === true) {
      const { snapshot, snapshotSync } = buildSnapshotState(baselineValid ? baseline : null);
      return {
        form: 'snapshot',
        text: snapshot.text,
        snapshot,
        sync: snapshotSync,
        reason: baselineValid ? 'forced-full' : 'no-baseline',
      };
    }

    const changedEntries = entries.filter((entry) => baseline.entries[entry.id] !== currentEntries[entry.id]);
    const baselineInactive = baseline.inactive && typeof baseline.inactive === 'object' && !Array.isArray(baseline.inactive)
      ? { ...baseline.inactive }
      : {};
    // 已被旧会话看过、后来移出活跃层但尚未删除的条目（归档是典型情况）仍要追踪；
    // 否则“先归档、后遗忘”时基线里已经没有这个 ID，旧会话就收不到最终失效通知。
    const removalMap = new Map();
    for (const id of Object.keys(baseline.entries)) {
      if (currentEntries[id]) continue;
      const kind = currentInactiveState(id);
      const archivedEntry = kind === 'archived' ? archivedById.get(id) : null;
      removalMap.set(id, { id, kind, summary: archivedEntry?.summary ?? '' });
    }
    for (const [id, previousKind] of Object.entries(baselineInactive)) {
      if (currentEntries[id]) continue; // 已恢复为活跃，由 changedEntries 发送新版本
      const nowKind = currentInactiveState(id);
      if (nowKind === previousKind) continue;
      if (nowKind === 'deleted' || (previousKind === 'archived' && nowKind === 'removed')) {
        removalMap.set(id, { id, kind: nowKind, summary: '' });
      }
    }
    const removedEntries = [...removalMap.values()];

    // ② 长期摘要按章节同步。基线有章节指纹时只发变化章节；旧基线缺少章节且摘要未变时
    // 直接把当前章节作为已知状态（不发送正文）；旧基线缺少章节且摘要已变时只做摘要模块重载，
    // 不连带重发活跃索引/浮动核心，更不退化成整份快照。
    const baselineSectionsKnown = baseline.summarySections && typeof baseline.summarySections === 'object'
      && !Array.isArray(baseline.summarySections);
    let baselineSections = baselineSectionsKnown
      ? { ...baseline.summarySections }
      : (baseline.summaryHash === summaryHash ? { ...currentSummarySections } : null);
    let summaryReset = baselineSections === null;
    let changedSections = [];
    let removedSections = [];
    if (!summaryReset) {
      const diff = diffLongTermSummarySections(baselineSections, summarySections);
      summaryReset = diff.reset;
      changedSections = diff.changed;
      removedSections = diff.removed;
    }

    // ③ 浮动核心：旧基线没有核心明细时只重载核心模块，不连带其他模块。
    const coreKnown = baseline.core && typeof baseline.core === 'object' && !Array.isArray(baseline.core);
    const baselineCore = coreKnown ? { ...baseline.core } : null;
    const coreChangedItems = coreKnown ? coreItems.filter((item) => baselineCore[item.id] !== currentCore[item.id]) : [];
    const coreRemovedIds = coreKnown ? Object.keys(baselineCore).filter((id) => !currentCore[id]) : [];
    const coreReset = !coreKnown;

    if (!summaryReset && changedSections.length === 0 && removedSections.length === 0
        && changedEntries.length === 0 && removedEntries.length === 0
        && !coreReset && coreChangedItems.length === 0 && coreRemovedIds.length === 0) {
      return { skip: 'unchanged' };
    }

    const budget = resolveContextBudget(contextWindow, config);
    const update = buildMemoryUpdate({
      summaryReset,
      summary: summaryReset ? filtered.text : undefined,
      summaryChanged: summaryReset || changedSections.length > 0 || removedSections.length > 0,
      summarySections: summaryReset ? [] : changedSections,
      summaryRemoved: summaryReset ? [] : removedSections,
      changedEntries,
      removedEntries,
      coreReset,
      coreItems,
      coreChanged: coreChangedItems,
      coreRemoved: coreRemovedIds,
      maxBytes: budget.bytes,
      maxTokens: budget.tokens,
    });

    if (update.tooLarge) {
      // 只有在同步基线的必需模块完全无法表达时才退回完整快照；普通删除、批量变化、摘要更新不再走全量。
      const { snapshot, snapshotSync } = buildSnapshotState(baseline);
      return {
        form: 'snapshot',
        text: snapshot.text,
        snapshot,
        sync: snapshotSync,
        changed: changedEntries.length,
        deleted: removedEntries.length,
        summaryChanged: summaryReset || changedSections.length > 0 || removedSections.length > 0,
        coreChanged: coreReset || coreChangedItems.length > 0 || coreRemovedIds.length > 0,
        reason: 'update-unrepresentable',
      };
    }

    const included = update.included;
    // ④ 新基线只覆盖本消息真正写出的模块；未写出的部分保持旧状态，下一轮继续发送。
    const nextEntries = { ...baseline.entries };
    const nextInactive = { ...baselineInactive };
    for (const entry of included.changedEntries) {
      nextEntries[entry.id] = currentEntries[entry.id];
      delete nextInactive[entry.id];
    }
    for (const removed of included.removedEntries) {
      delete nextEntries[removed.id];
      nextInactive[removed.id] = removed.kind;
    }

    let nextCore = baselineCore;
    if (included.coreReset) {
      nextCore = { ...currentCore };
    } else if (nextCore) {
      for (const item of included.coreChanged) nextCore[item.id] = currentCore[item.id];
      for (const id of included.coreRemoved) delete nextCore[id];
    }
    const coreComplete = nextCore && sameSyncMap(nextCore, currentCore);
    const nextCoreHash = coreComplete
      ? coreHash
      : (nextCore ? sha256(JSON.stringify(Object.entries(nextCore).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))) : baseline.coreHash ?? '');
    const nextCoreStateHash = nextCore ? sha256(JSON.stringify(Object.entries(nextCore).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))) : baseline.coreStateHash ?? '';

    let nextSections = baselineSections ? { ...baselineSections } : null;
    if (included.summaryReset) {
      nextSections = { ...currentSummarySections };
    } else if (nextSections) {
      for (const section of included.summarySections) nextSections[section.key] = sha256(section.text);
      for (const key of included.summaryRemoved) delete nextSections[key];
    }
    const summaryComplete = nextSections && sameSyncMap(nextSections, currentSummarySections);
    const nextSummaryHash = summaryComplete
      ? summaryHash
      : (nextSections ? longTermSummarySectionsStateHash(nextSections) : baseline.summaryHash ?? '');
    const nextSummaryStateHash = nextSections ? longTermSummarySectionsStateHash(nextSections) : baseline.summaryStateHash ?? '';

    const nextSync = {
      ...baseline,
      v: 3,
      summaryHash: nextSummaryHash,
      summaryHashMode: 'sections',
      ...(nextSections ? { summarySections: nextSections } : {}),
      summaryStateHash: nextSummaryStateHash,
      entries: nextEntries,
      inactive: nextInactive,
      coreHash: nextCoreHash,
      ...(nextCore ? { core: nextCore } : {}),
      coreStateHash: nextCoreStateHash,
    };
    if (!nextSections) delete nextSync.summarySections;
    if (!nextCore) delete nextSync.core;

    return {
      form: 'update',
      text: update.text,
      update,
      sync: nextSync,
      changed: included.changedEntries.length,
      deleted: included.removedEntries.length,
      summaryChanged: included.summaryReset || included.summarySections.length > 0 || included.summaryRemoved.length > 0,
      coreChanged: included.coreReset || included.coreChanged.length > 0 || included.coreRemoved.length > 0,
      coreAdded: included.coreChanged.length,
      coreRemoved: included.coreRemoved.length,
      summaryReset: included.summaryReset,
      summarySections: included.summarySections.length,
      summaryRemoved: included.summaryRemoved.length,
      partial: changedEntries.length > included.changedEntries.length
        || removedEntries.length > included.removedEntries.length
        || (summaryReset ? !included.summaryReset : (changedSections.length > included.summarySections.length || removedSections.length > included.summaryRemoved.length))
        || (coreReset ? !included.coreReset : (coreChangedItems.length > included.coreChanged.length || coreRemovedIds.length > included.coreRemoved.length)),
    };
  }

  async function flushInjectionInner(agent, options = {}) {
    if (!isRootWorkspaceAgent(agent, config.privateWorkspace)) {
      return { injected: false, reason: 'not-workspace-root' };
    }
    // v2.2.1：只有已授权的聊天渠道才能收到私人记忆（快照/增量）。
    const gate = chatGateOf(agent);
    if (!gate.allowed) {
      return { injected: false, reason: `channel-not-allowed:${gate.reason}` };
    }
    const sessionId = agent?.session?.id ?? '';
    const generationAtStart = sessionId ? (sessionInjectionGeneration.get(sessionId) ?? 0) : 0;
    if (options.turn !== undefined && sessionId && lastFlushTurn.get(sessionId) === options.turn) {
      return { injected: false, reason: 'same-turn' };
    }
    let messages = [];
    try {
      messages = agent?.session?.deriveMessages?.() ?? [];
    } catch (error) {
      logWarn(ctx, '读取会话历史失败，按未注入处理', error);
    }
    // 新会话还没有任何真实对话时，后台整理变化不需要反复广播；首次请求前由 pre-step
    // 兜底一次性生成完整快照。compaction/forceFull 等安全恢复不受此限制。
    if (options.background === true && options.forceFull !== true && !hasHumanConversation(messages)) {
      return { injected: false, reason: 'empty-session' };
    }
    const desired = await desiredMemoryUpdate(agent, messages, options);
    if (desired.skip) {
      // 当前状态已经与宿主实际可见的基线一致，尚未被 claim 的旧增量请求直接取消。
      clearPendingMemoryMessages(agent);
      if (sessionId && options.turn !== undefined) lastFlushTurn.set(sessionId, options.turn);
      return { injected: false, reason: desired.skip, ...desired };
    }
    // 只与“最近一条”记忆消息比较。旧历史里出现过的相同文本不构成当前状态的去重依据：
    // A→B→A→B 时，最后一次 B 必须重新发送，否则模型当前看到的状态会停在 A。
    if (lastMemorySync(messages)?.text === desired.text) {
      clearPendingMemoryMessages(agent);
      if (sessionId && options.turn !== undefined) lastFlushTurn.set(sessionId, options.turn);
      return { injected: false, reason: 'unchanged', ...desired };
    }
    if (typeof agent.inject !== 'function' && !agent.inbox) {
      return { injected: false, reason: 'agent-inject-unavailable', ...desired };
    }
    // 本步兜底已经交付过新的记忆状态时，较早启动的异步队列任务必须让路。
    const generationNow = sessionId ? (sessionInjectionGeneration.get(sessionId) ?? 0) : 0;
    if (sessionId && generationNow > generationAtStart) {
      return { injected: false, reason: 'superseded-by-step', ...desired };
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: desired.text }],
      source: {
        kind: MEMORY_SOURCE_KIND,
        scope: 'workspace',
        form: desired.form,
        ...(typeof options.reason === 'string' && options.reason ? { reason: options.reason } : {}),
        ...(options.compactionId ? { compactionId: String(options.compactionId) } : {}),
        ...(desired.sync ? { sync: desired.sync } : {}),
        ...(options.turn !== undefined ? { turn: Number(options.turn) } : {}),
      },
    });
    const pending = pendingMemoryMessages(agent);
    let injected = false;
    if (pending.length > 0 && typeof agent.inbox?.replace === 'function') {
      const last = pending[pending.length - 1];
      if (memoryText(last) === desired.text) {
        for (const extra of pending.slice(0, -1)) {
          try { agent.inbox.remove?.(extra.id); } catch { /* 已被 claim */ }
        }
        if (sessionId && options.turn !== undefined) lastFlushTurn.set(sessionId, options.turn);
        return { injected: false, reason: 'pending-unchanged', ...desired };
      }
      let replaced = false;
      try {
        replaced = agent.inbox.replace(last.id, message);
      } catch {
        replaced = false;
      }
      for (const extra of pending.slice(0, -1)) {
        try { agent.inbox.remove?.(extra.id); } catch { /* 已被 claim */ }
      }
      if (!replaced) {
        agent.inject(message);
        injected = true;
      }
    } else {
      agent.inject(message);
      injected = true;
    }
    if (sessionId && options.turn !== undefined) lastFlushTurn.set(sessionId, options.turn);
    // v2.2.2：快照 / 增量同步单独计数（与自动召回、工具读取完全分开）。
    void retrievalLog.noteSync({
      form: desired.form,
      bytes: byteLength(desired.text),
      tokens: estimateTokens(desired.text),
      items: desired.form === 'snapshot' ? (desired.snapshot?.index?.shown ?? 0) : (desired.changed ?? 0) + (desired.deleted ?? 0) + (desired.coreAdded ?? 0),
      reason: desired.reason ?? null,
    }).catch(() => {});
    return { injected, reason: injected ? 'injected' : 'replaced', ...desired };
  }

  const injectionChains = new Map();
  const lastFlushTurn = new Map();
  // DSH 原生压缩完成后，下一次 pre-step 必须把最新长期记忆重新放进本步。
  // Map: sessionId -> { at, compactionId }；只有恢复快照真正进入历史后才清除。
  const compactionPending = new Map();
  // v2.3.2：只保留“代际”用于阻止较早启动的异步任务覆盖/重复当前步结果；
  // 不再保存跨 pre-step 的内存同步基线，避免宿主写回失败后重试被误判为已接收。
  const sessionInjectionGeneration = new Map();

  function recordStepMemoryDelivery(agent, message) {
    const sessionId = agent?.session?.id;
    if (!sessionId || !message?.source?.sync) return;
    const generation = (sessionInjectionGeneration.get(sessionId) ?? 0) + 1;
    sessionInjectionGeneration.set(sessionId, generation);
  }

  async function ensureInjected(agent, options = {}) {
    const sessionId = agent?.session?.id ?? `anonymous-${Math.random()}`;
    const previous = injectionChains.get(sessionId) ?? Promise.resolve();
    const run = previous.then(() => flushInjectionInner(agent, options), () => flushInjectionInner(agent, options));
    const guarded = run.catch(() => {});
    injectionChains.set(sessionId, guarded);
    try {
      return await run;
    } finally {
      if (injectionChains.get(sessionId) === guarded) injectionChains.delete(sessionId);
    }
  }

  /** 在有界时间内等待同会话已有注入任务；超时后继续走本步兜底，不阻塞聊天。 */
  async function waitForInjectionChain(sessionId, ms) {
    const chain = injectionChains.get(sessionId);
    if (!chain) return 'none';
    let timer = null;
    try {
      const outcome = await Promise.race([
        chain.then(() => 'done', () => 'failed'),
        new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(1, ms)); }),
      ]);
      return outcome;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function withTimeout(promise, ms, code = 'MEM_STEP_TIMEOUT', message = 'memory step sync timeout') {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(message), { code })), Math.max(1, ms));
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
  }

  function memoryMessageForStep(agent, desired, sourceExtra = {}) {
    return createUserMessage({
      content: [{ type: 'text', text: desired.text }],
      source: {
        kind: MEMORY_SOURCE_KIND,
        scope: 'workspace',
        form: desired.form,
        ...sourceExtra,
        ...(desired.sync ? { sync: desired.sync } : {}),
      },
    });
  }

  /** 把已排队但尚未被本轮 claim 的记忆消息移到本步，避免重复排队。 */
  function consumePendingMemoryForStep(agent, targetMessages) {
    const pending = pendingMemoryMessages(agent);
    const appended = [];
    for (const message of pending) {
      const same = targetMessages.some((existing) => existing?.id === message?.id
        || (existing?.source?.kind === MEMORY_SOURCE_KIND && memoryText(existing) === memoryText(message)));
      if (!same) {
        targetMessages.push(message);
        appended.push(message);
      }
      try { agent?.inbox?.remove?.(message.id); } catch { /* 已被 claim */ }
    }
    return appended;
  }

  function deriveSessionMessages(agent) {
    try { return agent?.session?.deriveMessages?.() ?? []; } catch { return []; }
  }

  /**
   * v2.3.2 首轮/每轮可靠兜底：在 pre-step 直接把缺失的完整快照或增量放进 decision.messages。
   * - 不依赖 agent/created 是否触发，也不依赖向量索引是否就绪；
   * - 已 claim 的排队快照、迟到队列与本步生成之间自动去重；
   * - 有界等待/计算超时后安全降级，只留自动召回继续工作；
   * - 仍受上层 root/渠道门禁约束（调用发生在门禁通过之后）。
   */
  async function syncMemoryForStep(agent, messages, decision, options = {}) {
    const sessionId = agent?.session?.id;
    if (!sessionId || !decision || !Array.isArray(decision.messages)) return decision;
    if (options.signal?.aborted) return decision;
    const deadline = Date.now() + Math.max(200, Number(options.budgetMs ?? 2500));
    const target = [...decision.messages];
    const initialDecisionLength = target.length;
    const outcome = { delivered: 0, forms: [], reason: null };
    const recordFailure = async (reason, error) => {
      const code = String(error?.code ?? 'MEM_STEP_SYNC_FAILED');
      logWarn(ctx, `本步记忆同步降级（${reason}）`, error);
      await retrievalLog.record({
        trigger: 'sync', injected: false, selected: 0,
        degraded: true, errorCode: code, skippedReason: `step-${reason}`,
      }).catch(() => {});
      requestDiagnostics(50);
    };

    try {
      const waitMs = Math.min(500, Math.max(50, deadline - Date.now()));
      const wait = await waitForInjectionChain(sessionId, waitMs);
      if (wait === 'timeout') logWarn(ctx, '已有记忆注入任务仍在运行，本步改走兜底');
      if (options.signal?.aborted) return decision;

      // 队列里还没有被宿主接受、且历史/本步都没有可用同步基线时，旧排队快照可能已经过期；
      // 直接丢弃它，按当前内容生成一份完整快照，确保首次请求拿到的是“当前”而不是旧视图。
      const seedMessages = [...deriveSessionMessages(agent), ...(Array.isArray(messages) ? messages : []), ...target];
      if (!lastMemorySync(seedMessages)?.sync) clearPendingMemoryMessages(agent);

      let late = [];
      for (let pass = 0; pass < 2; pass += 1) {
        const moved = consumePendingMemoryForStep(agent, target);
        if (moved.length > 0) {
          outcome.delivered += moved.length;
          outcome.forms.push(...moved.map((m) => m?.source?.form ?? 'message'));
          recordStepMemoryDelivery(agent, moved[moved.length - 1]);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 20) throw Object.assign(new Error('memory step sync deadline'), { code: 'MEM_STEP_TIMEOUT' });
        const effectiveMessages = [
          ...deriveSessionMessages(agent),
          ...(Array.isArray(messages) ? messages : []),
          ...target,
        ];
        const desired = await withTimeout(desiredMemoryUpdate(agent, effectiveMessages, {}), remaining);
        if (options.signal?.aborted) break;
        late = pendingMemoryMessages(agent);
        if (late.length > 0 && pass === 0) continue; // 计算期间又有 async 任务入队，下一轮先并入再算
        if (desired.skip) break;
        if (!desired.text) break;
        // 历史去重只看最近一次模型可见的记忆消息；不能拿更早的相同文本误过滤当前状态切换。
        if (lastMemorySync(effectiveMessages)?.text === desired.text) break;
        const message = memoryMessageForStep(agent, desired, { reason: desired.reason ?? 'pre-step-sync' });
        target.push(message);
        recordStepMemoryDelivery(agent, message);
        outcome.delivered += 1;
        outcome.forms.push(desired.form ?? 'message');
        void retrievalLog.noteSync({
          form: desired.form,
          bytes: byteLength(desired.text),
          tokens: estimateTokens(desired.text),
          items: desired.form === 'snapshot'
            ? (desired.snapshot?.index?.shown ?? 0)
            : (desired.changed ?? 0) + (desired.deleted ?? 0) + (desired.coreAdded ?? 0),
          reason: desired.reason ?? 'pre-step-sync',
        }).catch(() => {});
        break;
      }
      // 计算窗口内最后到达的 async 队列消息也必须并入本步或从未消费队列移除，不能留下重复项。
      const finalLate = consumePendingMemoryForStep(agent, target);
      if (finalLate.length > 0) {
        outcome.delivered += finalLate.length;
        outcome.forms.push(...finalLate.map((m) => m?.source?.form ?? 'message'));
        recordStepMemoryDelivery(agent, finalLate[finalLate.length - 1]);
      }

      // 没有产生新消息时，把本步已有的 memory 消息同步到代际基线，挡住迟到的重复队列。
      if (outcome.delivered === 0) {
        const existing = target.filter((m) => m?.source?.kind === MEMORY_SOURCE_KIND).at(-1);
        if (existing?.source?.sync) recordStepMemoryDelivery(agent, existing);
      }
      if (target.length !== initialDecisionLength || outcome.delivered > 0) {
        decision = { ...decision, messages: target };
        requestDiagnostics(50);
      }
      outcome.reason = outcome.delivered > 0 ? 'delivered' : 'unchanged';
    } catch (error) {
      // 超时/读取失败只影响本步记忆同步；不阻断本轮聊天，不记录为永久已注入。
      // 已从 next-step 取出的消息必须继续放进本步，避免超时导致消息丢失。
      if (target.length !== initialDecisionLength) decision = { ...decision, messages: target };
      await recordFailure('sync', error);
      outcome.reason = 'degraded';
    }
    return decision;
  }

  async function queueMemoryForLiveAgents(options = {}) {
    // v2.2：记忆发生变化后立刻让检索语料缓存失效，避免下一轮召回拿到旧内容。
    invalidateCorpus();
    // v2.3.0：所有记忆变更（新增/修改/删除/归档/核心/摘要）统一在此同步向量索引。
    scheduleVectorSync();
    let agents = [];
    try {
      const registry = ctx.get?.('agents');
      agents = registry?.roots?.() ?? registry?.list?.() ?? [];
    } catch {
      agents = [];
    }
    if (lastRootAgent) agents = [...agents, lastRootAgent];
    const seen = new Set();
    for (const agent of agents) {
      const id = agent?.session?.id;
      if (!id || seen.has(id)) continue;
      if (options.excludeSessionId && id === options.excludeSessionId) continue;
      seen.add(id);
      if (!isRootWorkspaceAgent(agent, config.privateWorkspace)) continue;
      await ensureInjected(agent, {
        ...options,
        background: options.background !== false,
        forceFull: options.forceFull === true,
      }).catch((error) => {
        logWarn(ctx, '主动排队记忆更新失败', error);
      });
    }
  }

  /**
   * 压缩完成后，在下一次 pre-step 直接补进当前请求。
   * 这是关键：不能只依赖 inbox，因为压缩可能已经在请求组装前发生；
   * 旧的记忆快照可能被压缩摘要遮蔽，必须在摘要之后重新给出最新完整长期记忆。
   */
  async function injectAfterCompaction(agent, messages, decision) {
    const sessionId = agent.session.id;
    const pendingInfo = compactionPending.get(sessionId) ?? { at: Date.now(), compactionId: '' };
    // 只有恢复快照已经真正进入会话历史，才解除压缩待恢复标记。
    // 若本次恢复请求写回失败，历史里仍没有该恢复标记，下一次重试会继续补发完整快照。
    if (hasPostCompactionRecovery(messages, pendingInfo)) {
      compactionPending.delete(sessionId);
      return decision;
    }
    const desired = await desiredMemoryUpdate(agent, messages, { forceFull: true, reason: 'post-compaction' });
    if (desired.skip) return decision;
    const entered = Array.isArray(decision.messages) ? decision.messages : [];
    // 同一 decision 已经通过别的路径装入本次恢复快照时不再追加；pending 仍保留到历史确认。
    if (hasPostCompactionRecovery([...(messages ?? []), ...entered], pendingInfo)) {
      return decision;
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: desired.text }],
      source: {
        kind: MEMORY_SOURCE_KIND,
        scope: 'workspace',
        form: 'snapshot',
        reason: 'post-compaction',
        ...(pendingInfo.compactionId ? { compactionId: String(pendingInfo.compactionId) } : {}),
        ...(desired.sync ? { sync: desired.sync } : {}),
      },
    });
    for (const pending of pendingMemoryMessages(agent)) {
      try { agent.inbox?.remove?.(pending.id); } catch { /* 已被 claim */ }
    }
    recordStepMemoryDelivery(agent, message);
    void retrievalLog.noteSync({
      form: 'snapshot',
      bytes: byteLength(desired.text),
      tokens: estimateTokens(desired.text),
      items: desired.snapshot?.index?.shown ?? 0,
      reason: 'post-compaction',
    }).catch(() => {});
    // 不在这里删除 compactionPending；等待下一次 pre-step 在 messages 中看到恢复快照后再清除。
    return { ...decision, messages: [...entered, message] };
  }

  /* -------------------- v2.1 深度记忆调度 -------------------- */

  /** 清理共同回忆录里指向已删除/不存在记忆的关联（删除后的收尾）。 */
  async function reconcileMemoirLinks() {
    if (config.memoirEnabled === false) return null;
    try {
      const [active, archived] = await Promise.all([store.listActive(), store.listArchived()]);
      const valid = [...new Set([
        ...active.map((entry) => entry.id),
        ...archived.filter((entry) => entry.status !== 'deleted').map((entry) => entry.id),
      ])];
      return await memoir.reconcile(valid);
    } catch (error) {
      logWarn(ctx, '共同回忆录关联清理失败', error);
      return null;
    }
  }
  let deepTimer = null;
  let deepLastCheck = 0;

  /**
   * 安排一次深度记忆检查。真正的模型调用只在 dueIncremental/dueConsolidation 判定到期后发生，
   * 且受每小时次数、冷却与每日次数约束；模型不可用时降级为规则提取。
   */
  function scheduleDeepWork(delayMs = 1500) {
    if (config.deepEnabled === false) return;
    if (deepTimer) return;
    deepTimer = setTimeout(async () => {
      deepTimer = null;
      if (Date.now() - deepLastCheck < 60_000) return;
      deepLastCheck = Date.now();
      try {
        const due = await deep.dueIncremental();
        if (due.due) {
          const result = await deep.runIncremental(due.reason);
          if (result?.ok && ((result.run?.added ?? 0) + (result.run?.updated ?? 0) + (result.run?.memoir ?? 0)) > 0) {
            await queueMemoryForLiveAgents({ reason: 'deep-extract' });
          }
        }
        // 2.4.2：周期整合按批处理（每批 ≤ 2 次底层请求）；同一轮检查内串行处理已到期的多个批次，
        // 受每日批次额度、失败退避与工作锁约束；单批失败不阻塞后续批次（失败批次轮转/延期）。
        const attemptedKeys = new Set();
        for (let round = 0; round < 8; round += 1) {
          const consolidation = await deep.dueConsolidation();
          if (!consolidation.due) break;
          if (consolidation.recordKey) {
            if (attemptedKeys.has(consolidation.recordKey)) break;
            attemptedKeys.add(consolidation.recordKey);
          }
          const result = await deep.runConsolidation(consolidation.reason);
          if (result?.ok) await queueMemoryForLiveAgents({ reason: 'deep-consolidate' });
          if (result?.skipped) break;
          if (result?.ok === false) {
            // 仅当本地操作失败、且失败批次与已验证计划已安全落盘时才让位给后续批次；
            // 磁盘/权限/状态持久化等系统性故障仍立即终止本轮。
            if (result.code === 'LOCAL_WRITE_FAILED' && result.safeToContinue === true) continue;
            break;
          }
        }
        // v2.1.2：补偿队列（仅处理规则降级过、且到期的切片；有上限与退避，不碰历史 legacy）。
        try {
          const compensation = await deep.runCompensation();
          if (compensation?.ok) await queueMemoryForLiveAgents({ reason: 'deep-compensate' });
        } catch (error) {
          logWarn(ctx, '深度记忆补偿失败', error);
        }
      } catch (error) {
        logWarn(ctx, '深度记忆调度失败', error);
      }
    }, Math.max(0, Number(delayMs) || 0));
    deepTimer.unref?.();
  }

  /* -------------------- v2.2 统一检索 + 每轮自动召回 -------------------- */
  // 每个会话最近一次召回的查询指纹与次数：同一用户回合内不重复检索/注入。
  const recallState = new Map();
  // 语料缓存：raw+archive+memoir+core+summary 读取成本较高，短 TTL 复用；
  // 任何一次召回前都会重新读 summary 过滤结果，避免拿到刚被删除的内容。
  const corpusCache = { at: 0, data: null };
  const CORPUS_TTL_MS = 15000;

  async function memoryCorpus(force = false) {
    const now = Date.now();
    const sig = corpusSignature();
    if (!force && corpusCache.data && now - corpusCache.at < CORPUS_TTL_MS && corpusCache.sig === sig) return corpusCache.data;
    const memoirRevision = memoir.revision;
    const [summary, entries, archived, deleted, memoirItems] = await Promise.all([
      store.readSummary(),
      store.listActive(),
      store.listArchived(),
      store.listDeleted(),
      memoir.list({ includeArchived: true }),
    ]);
    const filtered = filterSummaryForInjection(summary, deleted);
    const data = {
      summaryText: filtered.text,
      entries,
      archived,
      memoir: config.memoirEnabled === false || config.deepMemoirEnabled === false ? [] : memoirItems,
      core: config.coreEnabled === false ? [] : core.list(),
      forbiddenSketches: typeof store.forbiddenSketches === 'function' ? store.forbiddenSketches() : [],
      deletedCount: deleted.length,
    };
    data.memoirById = new Map(data.memoir.map(item => [item.id, item]));
    data.memoirRevision = memoirRevision;
    corpusCache.at = now;
    corpusCache.sig = sig;
    corpusCache.data = data;
    // v2.3.0：向量召回回查真实来源时复用同一份语料
    recentActiveCache.length = 0;
    recentActiveCache.push(...entries);
    recentArchiveCache.length = 0;
    recentArchiveCache.push(...archived);
    return data;
  }

  /** 记忆写入后立刻失效缓存，保证下一轮抓到最新内容。 */
  function invalidateCorpus() {
    corpusCache.at = 0;
    corpusCache.data = null;
    corpusCache.sig = '';
  }

  /** 轻量签名：任何写入（新增/更新/删除/摘要版本）都会改变它，用于免 IO 失效缓存。 */
  function corpusSignature() {
    const state = store?._state ?? {};
    return `${memoir.revision}:${config.memoirEnabled}:${config.deepMemoirEnabled}:${state.totalAdded ?? 0}:${state.summaryVersion ?? 0}:${state.revisionSeq ?? 0}:${state.tombstones?.length ?? 0}:${(state.longTermForgotten ?? []).length}`;
  }

  /** 2C-3：最近 N 字符的有限上下文；空上下文返回空串，不改变原查询。 */
  function assistedContextTail(query) {
    if (config.assistedContextEnabled === false) return '';
    const context = String(query?.context ?? '').trim();
    if (!context) return '';
    const maxChars = Math.max(1, Number(config.assistedContextChars ?? 400));
    return context.slice(-maxChars);
  }

  /**
   * 2C-3：向量召回。实际模式可启用“primary + 最近400字符上下文”辅助查询；
   * 辅助查询无命中/失败时回退原始 primary-only 查询。shadow 使用 report=false 静默调用。
   */
  async function recallVectorData(query, options = {}) {
    if (config.embeddingEnabled !== true || options.vector === false) return { vectorHits: null, vectorInfo: null };
    if (vectorIndex.loaded && !vectorIndex.chunks.size && vectorIndex.status.reason === 'absent') return { vectorHits: null, vectorInfo: null };
    const recallStarted = Date.now();
    const corpus = options.corpus ?? await memoryCorpus();
    const lookup = {
      corpus,
      // 先排除不参与本轮的归档，避免占用普通记忆的 topK。
      accept: row => row.source !== 'memoir' || (corpus.memoirById.has(row.id)
        && (query.historyIntent === true || corpus.memoirById.get(row.id).status !== 'archived')),
    };
    const primary = String(query?.primary ?? '');
    const tail = options.contextAssist === true ? assistedContextTail(query) : '';
    let recall;
    let assist = false;
    let fallback = false;
    if (tail) {
      assist = true;
      const assistedQuery = buildAssistedVectorQuery(query, { maxContextChars: Number(config.assistedContextChars ?? 400) });
      recall = await vectorRetriever.recall(assistedQuery, lookup).catch(() => ({ hits: [], reason: 'error', ms: 0 }));
      if (!(recall.hits?.length > 0)) {
        const primaryRecall = await vectorRetriever.recall(primary, lookup).catch(() => ({ hits: [], reason: 'error', ms: 0 }));
        fallback = true;
        recall = { ...primaryRecall, fallbackFrom: 'primary+context' };
      }
    } else {
      recall = await vectorRetriever.recall(primary, lookup).catch(() => ({ hits: [], reason: 'error', ms: 0 }));
    }
    const vectorHits = recall.hits?.length > 0 ? VectorRetriever.toHitMap(recall.hits) : null;
    const vectorInfo = {
      hits: recall.hits?.length ?? 0,
      reason: recall.reason ?? null,
      ms: recall.ms ?? (Date.now() - recallStarted),
      assist,
      fallback,
    };
    if (options.report !== false && recall.reason && recall.reason !== 'disabled') {
      vectorLastDegradedAt = new Date().toISOString();
      vectorLastDegradedReason = String(recall.reason).slice(0, 120);
      await retrievalLog.record({
        trigger: 'vector', injected: false, selected: 0, degraded: true,
        errorCode: 'EMBED_DEGRADED', skippedReason: String(recall.reason).slice(0, 60), durationMs: vectorInfo.ms,
      }).catch(() => {});
      requestDiagnostics(50);
    }
    return { vectorHits, vectorInfo };
  }

  function buildAssistedPool(query, corpus, vectorHits) {
    return buildSafeCandidatePool({
      query,
      corpus,
      vectorHits: vectorHits ?? null,
      options: {
        ...assistedOptionsFromConfig(config),
        allowSuperseded: false,
      },
    });
  }

  /**
   * 2C-3：最终注入前的重校验。重新读取当前源、检查哈希/删除/遗忘/状态，
   * 并强制模型选择 ID 必须仍在原始候选白名单中。
   */
  function buildAssistedRevalidator(query, pool) {
    return async (ids, selected) => {
      const freshCorpus = await memoryCorpus(true);
      const entryIndex = new Map();
      for (const entry of freshCorpus.entries ?? []) entryIndex.set(entry.id, { ...entry, __source: 'active' });
      for (const entry of freshCorpus.archived ?? []) if (!entryIndex.has(entry.id)) entryIndex.set(entry.id, { ...entry, __source: 'archive' });
      const now = Date.now();
      const poolById = new Map();
      for (const item of pool ?? []) {
        const id = String(item?.id ?? '');
        if (!id) continue;
        if (!poolById.has(id)) poolById.set(id, []);
        poolById.get(id).push(item);
      }
      const modelSelected = Array.isArray(selected) && selected.length > 0;
      const out = [];
      const seen = new Set();
      for (const rawId of ids ?? []) {
        const id = String(rawId ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const original = (poolById.get(id) ?? [])[0] ?? null;
        // 模型选择必须来自原始候选白名单；本地回退可在当前源按 ID 重新定位。
        if (modelSelected && !original) continue;
        let resolved = null;
        if (original?.source && original.source !== 'related') {
          resolved = resolveCandidate({
            source: original.source,
            id,
            corpus: freshCorpus,
            entryIndex,
            now,
            historyIntent: query.historyIntent === true,
          });
        } else {
          for (const source of ['active', 'archive', 'core', 'memoir', 'summary']) {
            resolved = resolveCandidate({
              source,
              id,
              corpus: freshCorpus,
              entryIndex,
              now,
              historyIntent: query.historyIntent === true,
            });
            if (resolved) break;
          }
        }
        if (!resolved) continue;
        if (original?.hash && resolved.hash && original.hash !== resolved.hash) continue;
        const filtered = filterCandidates([resolved], {
          forbiddenSketches: freshCorpus.forbiddenSketches ?? [],
          forgetSimilarityThreshold: Number(config.forgetSimilarityThreshold ?? 0.55),
          historyIntent: query.historyIntent === true,
          allowSuperseded: false,
        });
        if (filtered.kept.length === 0) continue;
        out.push({ ...resolved, score: original?.preScore ?? resolved.score ?? 0 });
      }
      return out;
    };
  }

  function renderAssistedItems(items, baseResult) {
    const maxItems = Math.max(1, Number(config.retrievalInjectMax ?? 12));
    const selected = Array.isArray(items) ? items.slice(0, maxItems) : [];
    const counts = {};
    for (const item of selected) counts[item.source] = (counts[item.source] ?? 0) + 1;
    const sourceLine = Object.entries(counts)
      .map(([source, count]) => `${SOURCE_LABEL[source] ?? source}${count}`)
      .join(' ');
    return renderRecallText(selected, {
      maxBytes: Number(config.retrievalMaxBytes ?? 24000),
      maxTokens: Number(config.retrievalMaxTokens ?? 6000),
      maxItems,
      stats: { ...(baseResult?.stats ?? {}), selected: selected.length, sourceLine },
    });
  }

  /** 辅助检索独立审计：只记录匿名计数、耗时、Token 与失败原因，不写正式 counters。 */
  async function recordAssistedOutcome(input) {
    const oldIds = new Set((input.localItems ?? []).map((item) => String(item?.id ?? '')).filter(Boolean));
    const newIds = new Set((input.finalItems ?? []).map((item) => String(item?.id ?? '')).filter(Boolean));
    let overlap = 0;
    for (const id of newIds) if (oldIds.has(id)) overlap += 1;
    const added = [...newIds].filter((id) => !oldIds.has(id)).length;
    const removed = [...oldIds].filter((id) => !newIds.has(id)).length;
    const llm = input.outcome?.llm ?? {};
    const usage = tokenUsageOf(llm.usage);
    const failedStatus = ['failed', 'invalid', 'timeout', 'aborted', 'skipped'].includes(String(llm.status ?? ''));
    const failure = failedStatus
      ? String(llm.reason ?? llm.errorCode ?? input.outcome?.reason ?? '').slice(0, 120)
      : '';
    const provider = llm.route?.provider ?? assistedRouteState.current?.provider ?? null;
    const model = llm.route?.model ?? assistedRouteState.current?.model ?? null;
    await retrievalLog.recordAssisted({
      mode: input.mode,
      strategy: config.assistedTriggerMode,
      decision: input.outcome?.mode ?? 'error',
      reason: String(input.outcome?.reason ?? '').slice(0, 120),
      sessionRef: sha256(String(input.sessionId ?? '')).slice(0, 16),
      turn: input.meta?.turn ?? null,
      durationMs: Math.max(0, Date.now() - input.started),
      llmDurationMs: llm.latencyMs ?? null,
      promptTokensEstimate: llm.promptTokensEstimate ?? null,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      cacheReadTokens: usage.cacheReadTokens,
      usageSource: llm.usage ? 'provider' : 'unknown',
      requests: llm.requests ?? null,
      failure,
      errorCode: llm.errorCode ?? null,
      oldCount: oldIds.size,
      newCount: newIds.size,
      added,
      removed,
      overlap,
      changed: added > 0 || removed > 0,
      llmCalled: llm.called === true,
      provider,
      model,
      reasoningEffort: llm.reasoningEffort ?? config.assistedReasoningEffort,
      injected: input.injected === true,
    }).catch(() => {});
  }

  /** 2C-4：只读历史重建 job 的独立状态文件（不修改生产记忆）。 */
  async function readHistoryRebuildStatus() {
    const dir = String(config.historyRebuildDir ?? '').trim();
    if (!dir) return { configured: false, dir: '', available: false, status: null, error: '' };
    const file = path.join(dir, 'rebuild-status.json');
    try {
      const raw = await fs.readFile(file, 'utf8');
      const value = JSON.parse(raw);
      return { configured: true, dir, available: true, status: value, error: '' };
    } catch (error) {
      if (error?.code === 'ENOENT') return { configured: true, dir, available: false, status: null, error: '' };
      return { configured: true, dir, available: false, status: null, error: String(error?.message ?? error).slice(0, 160) };
    }
  }

  /** 统一检索入口（自动召回与工具共用）。 */
  async function runUnifiedSearch(query, options = {}) {
    let corpus = await memoryCorpus();
    // v2.3.0：向量通道独立召回（不依赖关键词结果），失败/关闭时静默降级。
    const vectorData = await recallVectorData(query, {
      corpus,
      vector: options.vector,
      contextAssist: options.contextAssist === true,
      report: true,
    });
    const vectorHits = vectorData.vectorHits;
    const vectorInfo = vectorData.vectorInfo;
    // 等待查询向量期间若有编辑或归档，关键词路径也不能继续用旧文本。
    if (corpus.memoirRevision !== memoir.revision) {
      for (const key of vectorHits?.keys() ?? []) if (key.startsWith('memoir:')) vectorHits.delete(key);
      corpus = await memoryCorpus(true);
    }
    const result = searchUnified({
      query,
      corpus,
      options: {
        minScore: Number(config.retrievalMinScore ?? 2),
        candidatesMax: Number(config.retrievalCandidatesMax ?? 30),
        injectMax: Number(config.retrievalInjectMax ?? 12),
        relatedDepth: Number(config.retrievalRelatedDepth ?? 2),
        historyBoost: Number(config.retrievalHistoryBoost ?? 1.6),
        maxBytes: Number(config.retrievalMaxBytes ?? 24000),
        maxTokens: Number(config.retrievalMaxTokens ?? 6000),
        forbiddenSketches: corpus.forbiddenSketches,
        forgetSimilarityThreshold: Number(config.forgetSimilarityThreshold ?? 0.55),
        allowSuperseded: options.allowSuperseded === true,
        ...(vectorHits ? { vectorHits, vectorFusion: true } : {}),
        // v2.2.2：单条摘录长度随 token 预算伸缩，否则 12 条 × 420 字永远用不满 6000 token 预算。
        detailChars: Number(options.detailChars
          ?? Math.max(420, Math.floor((Number(config.retrievalMaxTokens ?? 6000) * 3) / Math.max(1, Number(config.retrievalInjectMax ?? 12))))),
      },
    });
    if (vectorInfo) result.stats.vector = vectorInfo;
    result.vectorHits = vectorHits;
    // 注意：这里只完成检索/渲染候选构造；是否注入由调用方在本步 decision 中确认。
    return result;
  }

  // v2.3.0：启动引导 —— 载入索引；缺失/损坏/版本不符则后台原子重建（不阻塞启动）。
  async function bootstrapVectorIndex() {
    if (config.embeddingEnabled !== true) return { skipped: 'disabled' };
    const verdict = embeddingClient.available();
    if (!verdict.ok) return { skipped: verdict.reason };
    const loaded = await vectorIndex.load();
    if (loaded.ok) {
      vectorReadyAt = new Date().toISOString();
      try { await syncVectorIndex(); } catch (error) { logWarn(ctx, '启动后向量对账失败', error); }
      return { loaded: true, cause: 'compatible-index', ...loaded };
    }
    const previousReason = String(loaded.reason ?? 'unknown');
    const cause = previousReason === 'absent'
      ? 'first-build'
      : /chunk-version-mismatch|model-version-mismatch|dim-mismatch/.test(previousReason)
        ? 'version-migration'
        : /corrupt|bad-|index-missing|bin-too-short|slot-out-of-range/.test(previousReason)
          ? 'index-corrupt'
          : 'index-unreadable';
    const corpus = await memoryCorpus();
    const items = collectVectorItems(corpus);
    if (items.length === 0) {
      // 确认没有旧目录、没有重建任务后，允许第一条新回忆走增量建索引。
      if (previousReason === 'absent') {
        try { await fs.lstat(vectorIndex.dir); }
        catch (error) {
          if (error.code === 'ENOENT') vectorIndex.loaded = true;
        }
      }
      return { skipped: 'empty-corpus', cause, previousReason };
    }
    const started = Date.now();
    vectorRebuildActive = true;
    vectorRetriever.clearQueue();
    try {
      const built = await vectorRetriever.rebuild(items, {});
      logWarn(ctx, `向量索引已建立：条目 ${built.entries}、分块 ${built.chunks}、耗时 ${Date.now() - started} ms`);
      vectorReadyAt = new Date().toISOString();
      vectorRebuildActive = false;
      // 重建快照生成期间的并发变更必须用当前源再对账，不能直接信任旧快照。
      let syncResult = null;
      try { syncResult = await syncVectorIndex(); } catch (error) { logWarn(ctx, '重建后向量对账失败', error); }
      return { built: true, cause, previousReason, ...built, buildMs: Date.now() - started, sync: syncResult };
    } catch (error) {
      logWarn(ctx, `向量索引建立失败，降级为关键词检索：${String(error?.code ?? error?.message ?? error).slice(0, 120)}`);
      return { failed: String(error?.code ?? error?.message ?? error).slice(0, 120), cause, previousReason };
    } finally {
      vectorRebuildActive = false;
    }
  }
  const vectorBootstrap = config.embeddingEnabled === true ? bootstrapVectorIndex().catch(() => null) : Promise.resolve(null);
  function lastRealUserIndex(messages) {
    for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role !== 'user') continue;
      const kind = message?.source?.kind;
      if (kind && kind !== 'user') continue;
      const text = (Array.isArray(message?.content) ? message.content : [])
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text).join('\n').trim();
      if (text) return index;
    }
    return -1;
  }

  /** 当前消息序列是否已进入工具/续步阶段（最后一条真实用户消息之后已有工具消息或工具调用）。 */
  function looksLikeToolContinuation(messages) {
    const index = lastRealUserIndex(messages);
    if (index < 0) return true;
    for (let cursor = index + 1; cursor < (messages?.length ?? 0); cursor += 1) {
      const message = messages[cursor];
      if (message?.role === 'tool') return true;
      const parts = Array.isArray(message?.content) ? message.content : [];
      if (message?.role === 'assistant' && (message?.tool_calls?.length > 0
        || parts.some((part) => part?.type === 'tool-call' || part?.type === 'tool_use' || part?.type === 'tool-result'))) {
        return true;
      }
    }
    return false;
  }

  async function appendRetrievalInjection(agent, messages, decision, modelSelection, signal, meta = {}) {
    if (config.retrievalEnabled === false) return decision;
    if (signal?.aborted) return decision;
    if (!isRootWorkspaceAgent(agent, config.privateWorkspace)) return decision;
    const sessionId = agent?.session?.id;
    if (!sessionId) return decision;
    // v2.2.1：召回同样受聊天渠道约束。
    const gate = chatGateOf(agent, modelSelection);
    if (!gate.allowed) {
      await retrievalLog.record({
        trigger: 'auto', sessionId, injected: false, selected: 0,
        skippedReason: `channel-not-allowed:${gate.reason}`, degraded: true,
      }).catch(() => {});
      return decision;
    }

    const started = Date.now();
    const query = buildRecallQuery(messages, {
      contextTurns: Number(config.retrievalContextTurns ?? 6),
      maxChars: Number(config.retrievalMaxQueryChars ?? 2400),
    });
    const queryHash = sha256(`${query.primary}\u0000${query.context.slice(-400)}`).slice(0, 16);

    // 同一回合去重：相同的"主提问+上下文"只检索一次；主提问变了才允许补充检索。
    const state = recallState.get(sessionId) ?? { hash: '', count: 0, at: 0 };
    const maxPerTurn = Math.max(1, Number(config.retrievalMaxPerTurn ?? 2));
    if (query.primary && state.hash === queryHash) {
      await retrievalLog.record({
        trigger: 'auto', sessionId, queryChars: query.primary.length, queryTokens: query.tokens.length,
        historyIntent: query.historyIntent, injected: false, selected: 0, skippedReason: 'same-query',
        durationMs: Date.now() - started,
      }).catch(() => {});
      return decision;
    }
    if (query.primary && Date.now() - state.at < 1000 && state.count >= maxPerTurn) {
      return decision;
    }
    if (!query.primary.trim()) {
      await retrievalLog.record({
        trigger: 'auto', sessionId, injected: false, selected: 0, skippedReason: 'no-user-query',
        durationMs: Date.now() - started,
      }).catch(() => {});
      return decision;
    }

    try {
      const assistedActive = config.assistedEnabled === true;
      const assistedShadow = assistedActive && config.assistedShadow === true;
      const assistedActual = assistedActive && !assistedShadow;
      const stepNumber = meta?.step == null ? null : Number(meta.step);
      const toolContinuation = (Number.isFinite(stepNumber) && stepNumber > 1) || looksLikeToolContinuation(messages);
      const turnKey = meta?.turn != null ? `turn:${String(meta.turn)}` : `query:${queryHash}`;

      // v2.3.2：查询执行是漏斗第一阶段；后续 render/queue 在结果可用后分别计数。
      retrievalLog.noteAutoQuery();
      // 有界等待检索：存储/worker 卡住时按无召回继续聊天，避免无限阻塞 pre-step。
      const result = await withTimeout(
        runUnifiedSearch(query, { contextAssist: assistedActual && config.assistedContextEnabled !== false }),
        Math.max(1000, Number(config.retrievalRecallTimeoutMs ?? 5000)),
        'MEM_RECALL_TIMEOUT',
        'memory recall timeout',
      );
      if (signal?.aborted) return decision;
      const stats = result.stats;
      const localItems = Array.isArray(result.items) ? result.items : [];
      let finalItems = localItems;
      let finalRender = result.render;
      let assistedOutcome = null;
      recallState.set(sessionId, { hash: queryHash, count: (state.hash === queryHash ? state.count : 0) + 1, at: Date.now() });

      // 2C-3：每个有效用户回合最多一次；工具续步与已尝试回合不调用模型。
      if (assistedActive && !toolContinuation && assistedTurnState.get(sessionId) !== turnKey) {
        assistedTurnState.set(sessionId, turnKey);
        const isCurrent = () => assistedTurnState.get(sessionId) === turnKey && signal?.aborted !== true;
        const outputLike = (outcome) => outcome && ['assisted', 'empty', 'fallback', 'stale'].includes(outcome.mode);
        if (assistedShadow) {
          // 影子：不等待、不改本次 decision、不写正式 counters/hit 统计。
          const shadowStarted = Date.now();
          const shadowTask = (async () => {
            try {
              const shadowCorpus = await memoryCorpus();
              let shadowVectorHits = result.vectorHits ?? null;
              if (config.embeddingEnabled === true && config.assistedContextEnabled !== false) {
                const vectorData = await recallVectorData(query, { corpus: shadowCorpus, contextAssist: true, report: false }).catch(() => ({ vectorHits: null }));
                shadowVectorHits = vectorData.vectorHits ?? shadowVectorHits;
              }
              const shadowPool = buildAssistedPool(query, shadowCorpus, shadowVectorHits).pool;
              const shadowRevalidator = buildAssistedRevalidator(query, shadowPool);
              const outcome = await assistedRetrieval.evaluate({
                sessionId,
                requestKey: turnKey,
                query,
                pool: shadowPool,
                localItems,
                signal,
                revalidate: shadowRevalidator,
                isCurrent,
              });
              const shadowItems = outputLike(outcome) ? outcome.items : localItems;
              await recordAssistedOutcome({
                mode: 'shadow', outcome, localItems, finalItems: shadowItems, sessionId,
                meta: { turn: meta?.turn ?? null }, started: shadowStarted, injected: false,
              });
            } catch (error) {
              await recordAssistedOutcome({
                mode: 'shadow',
                outcome: {
                  mode: 'error', items: localItems,
                  reason: String(error?.code ?? error?.message ?? 'shadow-error').slice(0, 120),
                  llm: { status: 'failed', called: false },
                },
                localItems, finalItems: localItems, sessionId,
                meta: { turn: meta?.turn ?? null }, started: shadowStarted, injected: false,
              });
            } finally {
              assistedShadowTasks.delete(shadowTask);
            }
          })();
          assistedShadowTasks.add(shadowTask);
          void shadowTask;
        } else {
          const assistedStarted = Date.now();
          try {
            const corpusForPool = await memoryCorpus();
            const pool = buildAssistedPool(query, corpusForPool, result.vectorHits ?? null).pool;
            const revalidator = buildAssistedRevalidator(query, pool);
            assistedOutcome = await assistedRetrieval.evaluate({
              sessionId,
              requestKey: turnKey,
              query,
              pool,
              localItems,
              signal,
              revalidate: revalidator,
              isCurrent,
            });
            if (outputLike(assistedOutcome)) {
              finalItems = Array.isArray(assistedOutcome.items) ? assistedOutcome.items : [];
              finalRender = renderAssistedItems(finalItems, result);
            }
          } catch (error) {
            logWarn(ctx, '辅助检索失败，本轮按本地筛选继续', error);
            assistedOutcome = { mode: 'error', items: localItems, reason: String(error?.code ?? error?.message ?? 'assisted-error').slice(0, 120), llm: { status: 'failed', called: false } };
            finalItems = localItems;
            finalRender = result.render;
          }
          await recordAssistedOutcome({
            mode: 'actual', outcome: assistedOutcome, localItems, finalItems, sessionId,
            meta: { turn: meta?.turn ?? null }, started: assistedStarted, injected: Boolean(finalRender?.text),
          });
          if (signal?.aborted) return decision;
        }
      }

      retrievalLog.noteAutoResult({
        candidates: stats.candidates,
        kept: stats.kept,
        rendered: Boolean(finalRender.text),
        items: finalRender.used?.length ?? 0,
        tokens: finalRender.tokens ?? 0,
      });

      if (!finalRender.text) {
        // 没有相关内容或辅助检索明确返回空：允许空结果，绝不为了凑数量硬塞。
        await retrievalLog.record({
          trigger: 'auto', sessionId, durationMs: Date.now() - started,
          queryChars: query.primary.length, queryTokens: query.tokens.length,
          historyIntent: query.historyIntent, intentReasons: query.reasons,
          candidates: stats.candidates, candidatesBySource: stats.candidatesBySource,
          relatedAdded: stats.relatedAdded, kept: stats.kept, selected: 0,
          dropped: stats.dropped, droppedReasons: stats.droppedReasons,
          archiveSelected: 0, injected: false, topScore: stats.topScore,
          skippedReason: assistedOutcome ? `assisted-${assistedOutcome.mode}` : 'no-match',
        }).catch(() => {});
        return decision;
      }

      const incoming = Array.isArray(decision?.messages) ? decision.messages : [];
      const renderHash = sha256(finalRender.text);
      if (incoming.some((message) => message?.source?.kind === RECALL_SOURCE_KIND && message?.source?.hash === renderHash)) {
        return decision;
      }
      if (signal?.aborted) return decision;
      const message = createUserMessage({
        content: [{ type: 'text', text: finalRender.text }],
        source: {
          kind: RECALL_SOURCE_KIND,
          scope: 'workspace',
          form: 'recall',
          hash: renderHash,
          count: finalRender.used.length,
          bytes: finalRender.bytes,
          tokens: finalRender.tokens,
        },
      });
      // 同一轮只保留一条召回消息：先清掉 inbox 里尚未消费的旧召回。
      for (const pending of (agent?.inbox?.nextStep ?? [])) {
        if (pending?.source?.kind !== RECALL_SOURCE_KIND) continue;
        try { agent.inbox.remove?.(pending.id); } catch { /* 已被 claim */ }
      }
      const archiveSelected = finalRender.used.filter((item) => item.source === 'archive').length;

      await retrievalLog.record({
        trigger: 'auto', sessionId, durationMs: Date.now() - started,
        queryChars: query.primary.length, queryTokens: query.tokens.length,
        historyIntent: query.historyIntent, intentReasons: query.reasons,
        candidates: stats.candidates, candidatesBySource: stats.candidatesBySource,
        relatedAdded: stats.relatedAdded, kept: stats.kept, selected: finalRender.used.length,
        dropped: stats.dropped, droppedReasons: stats.droppedReasons,
        matchTypes: stats.matchTypes, archiveSelected,
        injected: true, injectedBytes: finalRender.bytes, injectedTokens: finalRender.tokens,
        clipped: finalRender.clipped, skipped: finalRender.skipped, topScore: stats.topScore,
      }).catch(() => {});
      // 消息进入本步 decision，尚未证明模型请求已消费；分别计数，避免把检索成功当成最终注入成功。
      retrievalLog.noteAutoQueued({ items: finalRender.used.length, tokens: finalRender.tokens ?? 0 });
      vectorRetriever.noteInjection({
        hybrid: Boolean(result.stats.vector && Number(result.stats.vector.hits ?? 0) > 0),
        items: finalRender.used.length,
        tokens: finalRender.tokens ?? 0,
      });
      registerHitCandidates(agent, finalRender.used.map((item) => item.id));
      return { ...decision, messages: [...incoming, message] };
    } catch (error) {
      // 失败不阻塞聊天：记录错误并按无召回继续。
      logWarn(ctx, '自动召回失败，本轮按无召回继续', error);
      await retrievalLog.record({
        trigger: 'auto', sessionId, durationMs: Date.now() - started,
        injected: false, selected: 0, degraded: true, errorCode: String(error?.code ?? 'RECALL_FAILED'),
        skippedReason: 'error',
      }).catch(() => {});
      return decision;
    }
  }

  // Curator 合成长期记忆后，立即给存活会话排队一次更新（不等待下一 turn/end）。
  curator.onApplied = async () => {
    await queueMemoryForLiveAgents({ reason: 'curator-synthesis' });
    // 有新的短期记忆被整理后，顺便看看 Dreaming 是否到期（频率/阈值仍由它自己把关）。
    void dreaming.dueNow()
      .then((due) => (due.due ? dreaming.runOnce(due.reason) : null))
      .catch((error) => logWarn(ctx, 'Dreaming 到期检查失败', error));
  };
  // Dreaming 更新浮动核心后，同样让存活会话立刻看到。
  dreaming.onApplied = async () => {
    await queueMemoryForLiveAgents({ reason: 'dreaming-core' });
  };

  // 延后到 tools 服务就绪：模块级 inject 会把插件钉死在 agent 作用域，webServer 就注入不到了。
  const registerTools = (toolCtx) => {
    toolCtx.tools.register(textTool({
      name: 'memory_search',
      description: '检索私人工作区的**活跃**短期记忆原文。只搜活动层：冷库 archive 不在这里出现（要用 memory_lookup 或 memory_recall）。支持精确 ID、主题标签、关键词和中文 n-gram；返回完整记录、状态与记忆 ID。\n\n【使用规则】初始记忆索引只有概述，不能代替全文：涉及具体往事、时间、原因、原话、人物关系、偏好变化时，必须用本工具读原文，不要凭索引概述作答。活跃层没有结果时，改用 memory_lookup 查全库（含冷库与共同回忆录）。信息已足够时不要重复调用。',
      parameters: objectSchema({
        query: { type: 'string', description: '关键词或自然语言查询' },
        id: { type: 'string', description: '精确记忆 ID，例如 mem-1a2b3c4d' },
        tags: { type: 'string', description: '主题标签，多个用逗号分隔；要求全部匹配' },
        limit: { type: 'number', description: '最多返回条数，默认 10，最大 50' },
      }),
      async execute(args, exec) {
        assertToolAccess(exec.agent);
        const label = args.id || args.query || args.tags || '';
        if (!label) throw new Error('请提供 query、id 或 tags 之一');
        if (args.id) assertNoSecrets(String(args.id));
        if (args.query) assertNoSecrets(String(args.query));
        if (args.tags) assertNoSecrets(String(args.tags));
        // 明确只查活动层：冷库必须走 memory_recall，避免"顺手搜到旧账"。
        const results = await store.search(args.query, {
          id: args.id,
          tags: args.tags,
          limit: args.limit,
          includeArchived: false,
        });
        registerHitCandidates(exec.agent, results.map((entry) => entry.id));
        await retrievalLog.noteToolRead('memory_search', {
          returned: results.length, selected: results.length,
          sessionId: exec.agent?.session?.id ?? '',
        });
        return formatSearchResults(results, label);
      },
    }), { when: workspaceOnly });

    toolCtx.tools.register(textTool({
      name: 'memory_recall',
      description: '按需回忆过去：检索冷库 archive（以及可选的活动记忆）并返回完整原文。适用于用户明确要求「回忆过去、翻旧记录、以前那件事」，或活跃层查不到时补查历史。回忆不等于恢复：读取冷库不会把条目搬回短期记忆。需要一次跨全部来源（摘要/活跃/冷库/回忆录/核心/关联链）检索时用 memory_lookup。',
      parameters: objectSchema({
        query: { type: 'string', description: '要回忆的主题、人物或事件' },
        id: { type: 'string', description: '精确记忆 ID' },
        tags: { type: 'string', description: '主题标签，逗号分隔' },
        scope: { type: 'string', description: 'archive（默认，只翻冷库）、all（冷库 + 活动）、active（只查活动）' },
        limit: { type: 'number', description: '最多返回条数，默认使用配置的 archiveRecallLimit，最大 50' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const label = args.id || args.query || args.tags || '';
        if (!label) throw new Error('请提供 query、id 或 tags 之一');
        const scope = ['archive', 'all', 'active'].includes(String(args.scope)) ? String(args.scope) : 'archive';
        const limit = Math.max(1, Math.min(50, Number.parseInt(String(args.limit ?? config.archiveRecallLimit), 10) || config.archiveRecallLimit));
        const results = await store.recall(args.query, { id: args.id, tags: args.tags, limit, scope });
        registerHitCandidates(exec.agent, results.map((entry) => entry.id));
        await retrievalLog.noteToolRead('memory_recall', { selected: results.length, returned: results.length, sessionId: exec.agent?.session?.id ?? '' });
        return formatRecallResults(results, label, scope);
      },
    }), { when: workspaceOnly });

    // v2.2：统一检索——一次覆盖摘要、活跃记忆、冷库、共同回忆录、浮动核心与关联链。
    toolCtx.tools.register(textTool({
      name: 'memory_lookup',
      description: '统一记忆检索：一次跨**全部来源**（长期摘要小节、活跃记忆、历史冷库、共同回忆录、浮动核心、关联记忆链）检索，并按相关度返回带来源标签、时间、状态（当前有效/历史事实/已被替代/已过期/模型推测）与匹配依据的片段。\n\n【什么时候用】\n- 提到"还记得""上次""以前""之前""那天""当时"这类表述，且需要细节；\n- 需要具体时间、原因、原话、人物关系或某个事实的历史变化；\n- 活跃层 memory_search 没有结果，但事情确实发生过（冷库/回忆录里可能有）。\n\n【规则】索引只有概述，不能代替原文；本工具会返回正文摘录，需要更长的原文再用 memory_search（按 ID）。已删除与已遗忘内容不会返回；读取冷库不会恢复条目。信息已足够时不要重复调用；找不到可靠依据就如实说明，不要凭空补全。',
      parameters: objectSchema({
        query: { type: 'string', description: '自然语言或关键词，越具体越好（人物/事件/时间/地点）' },
        id: { type: 'string', description: '精确 ID（mem-xxxxxxxx / mm-xxxxxxxx / fc-xxxxxxxx / summary:xxxxxxxx）' },
        scope: { type: 'string', description: 'all（默认）、active、archive、summary、memoir、core；可逗号组合，例如 "active,archive"' },
        tags: { type: 'string', description: '标签过滤，逗号分隔（要求全部命中）' },
        history: { type: 'boolean', description: '是否按"历史提问"处理：允许返回历史事实与被替代信息的完整脉络' },
        limit: { type: 'number', description: '最多返回条数，默认 12，最大 30' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const label = String(args.id || args.query || args.tags || '').trim();
        if (!label) throw new Error('请提供 query、id 或 tags 之一');
        if (args.query) assertNoSecrets(String(args.query));
        const limit = Math.max(1, Math.min(30, Number.parseInt(String(args.limit ?? config.retrievalInjectMax), 10) || 12));
        const scopeList = String(args.scope ?? 'all').split(/[,，\s]+/).filter(Boolean);
        const allow = new Set(scopeList.includes('all') ? ['summary', 'active', 'archive', 'memoir', 'core', 'related'] : scopeList);
        const started = Date.now();
        try {
          const corpus = await memoryCorpus();
          const filteredEntries = allow.has('active') ? corpus.entries : [];
          const filteredArchive = allow.has('archive') ? corpus.archived : [];
          const filteredMemoir = allow.has('memoir') ? corpus.memoir : [];
          const filteredCore = allow.has('core') ? corpus.core : [];
          const queryText = String(args.query ?? label);
          const tokens = tokenize(queryText);
          const result = searchUnified({
            query: {
              primary: queryText,
              tokens,
              contextTokens: [],
              historyIntent: args.history === true,
              includeArchivedMemoir: scopeList.includes('memoir') || /^mm-[0-9a-f]{8}$/.test(label),
              memoirId: String(args.id ?? '').trim(),
              hints: undefined,
            },
            corpus: {
              summaryText: allow.has('summary') ? corpus.summaryText : '',
              entries: filteredEntries,
              archived: filteredArchive,
              memoir: filteredMemoir,
              core: filteredCore,
            },
            options: {
              minScore: 1,
              candidatesMax: Math.max(limit * 3, 30),
              injectMax: limit,
              relatedDepth: Number(config.retrievalRelatedDepth ?? 2),
              historyBoost: Number(config.retrievalHistoryBoost ?? 1.6),
              maxBytes: Number(config.retrievalMaxBytes ?? 24000),
              maxTokens: Number(config.retrievalMaxTokens ?? 6000),
              forbiddenSketches: corpus.forbiddenSketches,
              forgetSimilarityThreshold: Number(config.forgetSimilarityThreshold ?? 0.55),
              allowSuperseded: args.history === true,
              detailChars: 520,
            },
          });
          let hits = result.items;
          if (args.id) {
            const wanted = String(args.id).trim();
            hits = hits.filter((item) => item.id === wanted);
          }
          if (args.tags) {
            const wanted = String(args.tags).split(/[,，、]/).map((tag) => tag.trim()).filter(Boolean);
            hits = hits.filter((item) => wanted.every((tag) => (item.tags ?? []).some((own) => String(own).toLowerCase() === tag.toLowerCase())));
          }
          const rendered = renderUnifiedToolResult(hits, {
            stats: result.stats,
            maxBytes: Number(config.retrievalMaxBytes ?? 24000),
            maxTokens: Number(config.retrievalMaxTokens ?? 6000),
          });
          registerHitCandidates(exec.agent, hits.map((item) => item.id));
          await retrievalLog.noteToolRead('memory_lookup', {
            sessionId: exec.agent?.session?.id ?? '', durationMs: Date.now() - started,
            candidates: result.stats.candidates, candidatesBySource: result.stats.candidatesBySource,
            selected: hits.length, returned: hits.length, archiveSelected: result.stats.archiveSelected,
            injectedBytes: rendered.bytes, injectedTokens: rendered.tokens,
            dropped: result.stats.dropped, droppedReasons: result.stats.droppedReasons,
            skippedReason: hits.length === 0 ? 'no-match' : undefined,
          });
          return rendered.text || '（没有检索到相关记忆。已删除/已遗忘内容不会返回；可以换用更具体的关键词或时间再查一次。）';
        } catch (error) {
          // 工具失败要让模型知道"检索失败"，与"确实没有"区分开，但不阻塞对话。
          await retrievalLog.record({
            trigger: 'tool', sessionId: exec.agent?.session?.id ?? '', degraded: true,
            errorCode: String(error?.code ?? 'LOOKUP_FAILED'), selected: 0, injected: false,
          }).catch(() => {});
          return `（统一检索失败：${String(error?.message ?? error).slice(0, 160)}；这次没有拿到记忆，请不要凭猜测补全历史。）`;
        }
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_add',
      description: '向私人工作区新增一条短期记忆（原子事实/经历/偏好/状态变化/约定/更正）。Curator 之后会把短期记忆综合进长期认知；密码、令牌、密钥等会被拒绝。',
      parameters: objectSchema({
        content: { type: 'string', description: '完整、具体的事实正文，写明时间、来源和上下文' },
        summary: { type: 'string', description: '一句话概述；省略时自动从正文提取' },
        tags: { type: 'string', description: '主题标签，多个用逗号分隔' },
        source: { type: 'string', description: '来源，例如 conversation、用户指示、项目文件' },
        context: { type: 'string', description: '上下文，例如会话 ID、项目阶段、相关文件' },
        importance: { type: 'number', description: '重要度 0～3，默认 1' },
        session: { type: 'string', description: '来源会话 ID，用于溯源' },
        turn: { type: 'number', description: '来源轮次，用于溯源' },
        seq: { type: 'string', description: '来源事件序号范围，例如 88-96' },
        quote: { type: 'string', description: '支撑这条记忆的原话引文（自动计算指纹）' },
      }, ['content']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        if (typeof args.content !== 'string' || args.content.trim() === '') {
          throw new Error('content 必须是非空字符串');
        }
        const traceParts = [];
        if (args.session) traceParts.push(`session=${String(args.session).trim()}`);
        if (args.turn !== undefined && args.turn !== null && args.turn !== '') traceParts.push(`turn=${args.turn}`);
        if (args.seq) traceParts.push(`seq=${String(args.seq).trim()}`);
        const entry = await store.add({
          content: args.content,
          summary: args.summary,
          tags: args.tags,
          source: args.source ?? 'conversation',
          context: args.context ?? `session=${exec.agent?.session?.id ?? 'unknown'}`,
          importance: args.importance,
          trace: traceParts.join(' '),
          quote: args.quote ?? '',
        }).catch((error) => {
          if (error?.code === 'TOMBSTONED') {
            throw new Error(`这条事实已被用户删除（${error.memoryId}）；如确需重新记录，请先用 memory_restore("${error.memoryId}") 恢复原条目。`);
          }
          throw error;
        });
        return `已保存短期记忆 ${entry.id}\n- 时间: ${entry.createdAt}\n- 标签: ${(entry.tags ?? []).join(', ') || '无标签'}\n- 概述: ${entry.summary}\n（本轮结束时统一同步记忆更新）`;
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_curate',
      description: '按策展预算返回长期记忆全文和短期记忆材料：长期 25%、短期 50%、对话 25%。短期条目按完整块展示，不会从中间截断。可用 query 先缩小范围。',
      parameters: objectSchema({
        query: { type: 'string', description: '可选关键词；省略时整理全部短期记忆' },
        limit: { type: 'number', description: '最多展示多少条短期记忆，默认 80' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        let entries = await store.listActive();
        if (args.query) {
          const found = searchMemories(entries, { query: args.query, limit: 200 });
          entries = found;
        }
        const context = composeCurationContext({
          summary: await store.readSummary(),
          entries,
          conversation: recentConversationText(exec.agent, 2),
          maxBytes: config.curateMaxBytes,
          maxTokens: config.curateMaxTokens,
          entriesShown: args.limit ?? config.curateEntriesShown,
        });
        return context.text;
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_consolidate',
      description: '显式写入一份新的长期记忆，或用 mode 切换自动演化/冻结。旧版本会进入 summary_history；内容必须基于短期记忆，不得编造。默认 manual（冻结自动演化）。action=synthesize 时由后台模型基于当前材料生成一次长期综合（手动入口；受冻结与渠道保护约束）。',
      parameters: objectSchema({
        summary: { type: 'string', description: '新的长期记忆 Markdown；省略且提供 mode 时只切换模式' },
        mode: { type: 'string', description: 'auto（允许自动演化）或 manual（冻结当前版本）' },
        action: { type: 'string', description: "synthesize：手动触发一次模型长期综合（2.4.2 起自动综合只在新根会话首次消息触发，这是显式手动入口）" },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const action = String(args?.action ?? '').toLowerCase();
        if (action === 'synthesize') {
          // 2.4.2：保留手动综合能力；冻结（manual 模式）、渠道与版本保护由 _synthesizeLongTerm 内部处理。
          const result = await curator.synthesizeLongTerm('manual', {});
          if (result?.applied) return `长期综合已完成：${result.bytes} 字节，旧版本已进入 summary_history。`;
          if (result?.preview) return `长期综合预览已生成：${result.path}（${result.bytes} 字节）。`;
          return `长期综合未执行：${result?.reason ?? 'unknown'}`;
        }
        const mode = args.mode === 'auto' || args.mode === 'manual' ? args.mode : undefined;
        if (args.summary === undefined && mode) {
          const switched = await store.setSummaryMode(mode);
          return switched.changed
            ? `长期记忆更新方式已切换为 ${mode}。`
            : `长期记忆更新方式已经是 ${mode}，未改动。`;
        }
        if (typeof args.summary !== 'string' || args.summary.trim() === '') {
          throw new Error('summary 必须是非空字符串；只切换模式时请提供 mode');
        }
        assertNoSecrets(args.summary);
        if (byteLength(args.summary) > config.consolidateMaxBytes || estimateTokens(args.summary) > config.consolidateMaxTokens) {
          throw new Error(`摘要超过整理预算：${config.consolidateMaxBytes} 字节 / ${config.consolidateMaxTokens} tokens`);
        }
        const result = await store.writeSummary(args.summary, {
          mode: mode ?? 'manual',
          reason: 'memory_consolidate',
          source: 'tool',
        });
        return result.changed
          ? `长期记忆已更新，共 ${result.bytes} 字节；旧版本已进入 summary_history。`
          : '长期记忆内容未变化，未重复写入。';
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_core',
      description: '查看或维护浮动核心记忆（最多 10 条、由 Dreaming 自主综合的当前重点）。action=list 查看；update/add 需要提供来源短期记忆 ID；delete 会写入墓碑、Dreaming 不会复活；pin 固定后自动流程不能改；history/restore 查看并回退单条改动。',
      parameters: objectSchema({
        action: { type: 'string', description: 'list（默认）/add/update/delete/pin/history/restore' },
        id: { type: 'string', description: '浮动核心 ID，例如 fc-1a2b3c4d' },
        title: { type: 'string', description: '标题，≤30 字' },
        body: { type: 'string', description: '正文，≤400 字' },
        sources: { type: 'string', description: '来源短期记忆 ID，逗号分隔（至少 2 条）' },
        pinned: { type: 'boolean', description: 'pin 动作的目标状态，默认 true' },
        seq: { type: 'number', description: 'history 中要回退到的 seq' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const action = String(args.action ?? 'list');
        const [active, archived, deleted] = await Promise.all([store.listActive(), store.listArchived(), store.listDeleted()]);
        const common = {
          activeIds: active.map((entry) => entry.id),
          archivedIds: archived.filter((entry) => entry.status !== 'deleted').map((entry) => entry.id),
          deletedIds: deleted.map((entry) => entry.id),
          longTermText: await store.readSummary(),
          actor: 'tool',
          reason: 'memory_core',
        };
        if (action === 'list') {
          const stats = core.stats();
          if (core.items.length === 0) return `浮动核心记忆为空（上限 ${stats.maxItems} 条）。Dreaming 会在有新短期记忆时自动综合。`;
          const lines = core.items.map((item) => `${item.pinned ? '📌 ' : ''}[${item.id}] ${item.title}\n  ${item.body}\n  来源: ${item.sources.join(', ')}${item.updatedAt ? ` · 更新 ${item.updatedAt}` : ''}`);
          return `浮动核心记忆 ${stats.count}/${stats.maxItems} 条（${stats.bytes} B）：\n\n${lines.join('\n\n')}`;
        }
        if (action === 'add') {
          const sources = String(args.sources ?? '').split(/[,，\s]+/).filter(Boolean);
          const result = await core.add({ title: args.title, body: args.body, sources }, common);
          await queueMemoryForLiveAgents({ reason: 'core-add' });
          return `已新增浮动核心 ${result.item.id}（${sources.length} 条来源）。`;
        }
        if (action === 'update') {
          const patch = {};
          if (args.title !== undefined) patch.title = args.title;
          if (args.body !== undefined) patch.body = args.body;
          if (args.sources !== undefined) patch.sources = String(args.sources).split(/[,，\s]+/).filter(Boolean);
          if (Object.keys(patch).length === 0) throw new Error('update 至少要提供 title、body 或 sources 之一');
          const result = await core.update(String(args.id ?? ''), patch, common);
          await queueMemoryForLiveAgents({ reason: 'core-update' });
          return result.changed ? `已更新浮动核心 ${args.id}。` : `浮动核心 ${args.id} 内容没有变化。`;
        }
        if (action === 'delete') {
          const result = await core.remove(String(args.id ?? ''), 'tool-delete', common);
          await queueMemoryForLiveAgents({ reason: 'core-delete' });
          return `已删除浮动核心 ${args.id}；同样的内容不会被 Dreaming 重新写回。`;
        }
        if (action === 'pin') {
          const result = await core.setPinned(String(args.id ?? ''), args.pinned !== false, common);
          return result.changed ? `已${args.pinned === false ? '取消固定' : '固定'}浮动核心 ${args.id}。` : `浮动核心 ${args.id} 状态没有变化。`;
        }
        if (action === 'history') {
          const records = await core.history(String(args.id ?? ''));
          if (records.length === 0) return `浮动核心 ${args.id} 没有变更历史。`;
          return records.map((record) => `${record.seq}. ${record.ts} · ${record.op} · ${record.actor} · ${record.reason || '—'} · ${record.title}`).join('\n');
        }
        if (action === 'restore') {
          const result = await core.restoreFromHistory(String(args.id ?? ''), args.seq, common);
          await queueMemoryForLiveAgents({ reason: 'core-restore' });
          return result.changed ? `已把浮动核心 ${args.id} 回退到 seq ${args.seq} 之前的状态。` : '目标状态与当前一致，未改动。';
        }
        throw new Error(`未知的浮动核心操作 ${action}`);
      },
    }), { when: workspaceOnly });

    toolCtx.tools.register(textTool({
      name: 'memory_dream',
      description: 'Dreaming：深度整合记忆、维护浮动核心、提炼长期认知。action=status 查看状态与运行记录；run 立即跑一次（force=true 跳过频率限制）；revert 回滚某次运行的浮动核心。日常由调度自动执行，无需手动调用。',
      parameters: objectSchema({
        action: { type: 'string', description: 'status（默认）/run/revert' },
        force: { type: 'boolean', description: 'run 时忽略间隔与阈值' },
        runId: { type: 'string', description: 'revert 时要回滚的 Dreaming 运行 ID' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const action = String(args.action ?? 'status');
        if (action === 'status') {
          const status = await dreaming.status();
          return JSON.stringify(status, null, 2);
        }
        if (action === 'run') {
          const result = await dreaming.runOnce(args.force === true ? 'manual-force' : 'manual', { force: args.force === true });
          return formatDreamRunResult(result);
        }
        if (action === 'revert') {
          const result = await dreaming.revertRun(String(args.runId ?? ''));
          await queueMemoryForLiveAgents({ reason: 'dream-revert' });
          return `已回滚 Dreaming ${result.runId}：浮动核心现 ${result.coreItems} 条${result.summaryReverted ? '，长期记忆也已回滚' : ''}。`;
        }
        throw new Error(`未知的 Dreaming 操作 ${action}`);
      },
    }), { when: workspaceOnly });

    toolCtx.tools.register(textTool({
      name: 'memory_status',
      description: '查看私人工作区记忆各层状态：短期（含命中与活跃度）、冷库 archive、长期记忆版本、浮动核心、Dreaming 运行情况、Curator 状态与预算。',
      parameters: objectSchema({}),
      async execute(_args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const [stats, curatorStatus, snapshot, archive, usageStats, dreamStatus] = await Promise.all([
          store.stats(),
          curator.status(),
          snapshotFor(exec.agent),
          store.archiveSummary(),
          Promise.resolve(usage.stats()),
          dreaming.status(),
        ]);
        const active = await store.listActive();
        const ranked = rankByActivity(active, usage.all(), { now: Date.now(), halfLifeDays: config.usageHalfLifeDays });
        return JSON.stringify({
          ...stats,
          memoryDir: config.memoryDir,
          privateWorkspace: config.privateWorkspace,
          contextBudget: snapshot.contextBudget,
          archive: { ...archive, bytes: archive.bytes },
          core: { ...core.stats(), injected: snapshot.core, items: core.list() },
          usage: usageStats,
          activity: {
            halfLifeDays: config.usageHalfLifeDays,
            graceHours: config.activityGraceHours,
            mode: store.hitStatsMode,
            drivesArchiving: store.hitStatsMode === 'enforce',
            top: ranked.slice(0, 5).map((entry) => ({ id: entry.id, summary: entry.summary, activity: entry.activity, label: describeActivity(entry.activity) })),
          },
          dreaming: {
            enabled: dreamStatus.enabled,
            available: dreamStatus.available,
            due: dreamStatus.due,
            lastRun: dreamStatus.lastRun ? { runId: dreamStatus.lastRun.runId, status: dreamStatus.lastRun.status, finishedAt: dreamStatus.lastRun.finishedAt } : null,
            counters: dreamStatus.counters,
          },
          curator: curatorStatus,
          memoryRoute: routeState.current,
          // v2.2.1：聊天渠道隔离状态（后台白名单 + 各会话实际渠道）
          channel: channelDiagnostics(),
          // v2.2：检索可观测性（四类命中分开统计：候选 / 自动注入 / 工具读取 / 回答引用）
          retrieval: {
            enabled: config.retrievalEnabled !== false,
            maxBytes: config.retrievalMaxBytes,
            topK: config.retrievalTopK,
            minScore: config.retrievalMinScore,
            config: {
              enabled: config.retrievalEnabled !== false,
              candidatesMax: config.retrievalCandidatesMax,
              injectMax: config.retrievalInjectMax,
              maxBytes: config.retrievalMaxBytes,
              maxTokens: config.retrievalMaxTokens,
              contextTurns: config.retrievalContextTurns,
              relatedDepth: config.retrievalRelatedDepth,
              historyBoost: config.retrievalHistoryBoost,
              logEnabled: config.retrievalLogEnabled !== false,
            },
            counters: retrievalLog.summary(),
            funnel: {
              queries: retrievalLog.counters.autoQueries,
              results: retrievalLog.counters.autoResults,
              candidates: retrievalLog.counters.autoCandidates,
              kept: retrievalLog.counters.autoKept,
              rendered: retrievalLog.counters.autoRendered,
              renderedItems: retrievalLog.counters.autoRenderItems,
              renderedTokens: retrievalLog.counters.autoRenderTokens,
              queued: retrievalLog.counters.autoQueued,
              queuedItems: retrievalLog.counters.autoQueuedItems,
              queuedTokens: retrievalLog.counters.autoQueuedTokens,
              requestConsumed: 'unknown',
            },
            // v2.3.0：本地语义检索状态（计数/模型信息，不含正文与向量）
            embedding: {
              ...embeddingClient.diagnostics(),
              index: vectorIndex.status,
              retriever: vectorRetriever.diagnostics(),
              readiness: {
                readyAt: vectorReadyAt,
                lastDegradedAt: vectorLastDegradedAt,
                lastDegradedReason: vectorLastDegradedReason,
                rebuilding: vectorRebuildActive,
                syncRunning: vectorSyncRunning,
                syncRequested: vectorSyncRequested,
              },
            },
          },
          deep: await deep.status().catch(() => ({ enabled: config.deepEnabled !== false, error: 'status-unavailable' })),
          memoir: await memoir.stats().catch(() => null),
          taxonomy: coverageOf(active),
          snapshot: {
            totalBytes: snapshot.totalBytes,
            totalTokens: snapshot.totalTokens,
            core: snapshot.core,
            index: snapshot.index,
            summaries: snapshot.summaries,
          },
        }, null, 2);
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_forget',
      description: '软删除一条短期记忆；正文保留、可恢复。删除后仅由它支持的长期 claim 会从长期记忆和注入中移除，并阻止同样的短期事实被重新写入。',
      parameters: objectSchema({
        id: { type: 'string', description: '要删除的记忆 ID，例如 mem-1a2b3c4d' },
        reason: { type: 'string', description: '删除原因，便于以后追溯' },
      }, ['id']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('id 必须是非空字符串');
        const result = await store.forget(args.id, args.reason ?? '');
        if (!result.changed) return `记忆 ${args.id} 已经是删除状态，未重复处理。`;
        let scrub = null;
        try {
          scrub = await store.scrubLongTermForDeleted([result.entry]);
        } catch (error) {
          logWarn(ctx, '短期记忆已删除，但长期记忆清洗失败；注入过滤仍会兜底', error);
        }
        // 浮动核心的来源生命周期：删掉的记忆不能再挂在核心条目上。
        let coreScrub = null;
        try {
          const [active, archived, deleted] = await Promise.all([store.listActive(), store.listArchived(), store.listDeleted()]);
          coreScrub = await core.scrubSources([result.entry.id], {
            activeIds: active.map((entry) => entry.id),
            archivedIds: archived.filter((entry) => entry.status !== 'deleted').map((entry) => entry.id),
            deletedIds: deleted.map((entry) => entry.id),
            longTermText: await store.readSummary(),
          });
        } catch (error) {
          logWarn(ctx, '短期记忆已删除，但浮动核心来源清洗失败', error);
        }
        if (coreScrub?.changed) await queueMemoryForLiveAgents({ reason: 'core-source-scrub' });
        // v2.1：共同回忆录不得继续用已删除记忆作为关联证据。
        const memoirScrub = await reconcileMemoirLinks();
        return [
          `已软删除短期记忆 ${result.entry.id}`,
          `- 时间: ${result.entry.deletedAt}`,
          `- 原因: ${result.entry.deleteReason || '未填写'}`,
          scrub?.changed ? `- 已从长期记忆移除 ${scrub.removedLines} 条仅由它支持的 claim。` : '',
          coreScrub?.changed
            ? `- 浮动核心同步更新：${coreScrub.updated.length} 条去掉该来源，${coreScrub.removed.length} 条因无来源被移除。`
            : '',
          memoirScrub?.touched ? `- 共同回忆录同步：${memoirScrub.touched} 条回忆的关联已清理。` : '',
          `正文仍然保留；如需恢复，用 memory_restore("${result.entry.id}")。`,
        ].filter(Boolean).join('\n');
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_restore',
      description: '恢复一条被软删除的短期记忆；重复恢复不产生重复记录。恢复后重新参与检索、索引和后续长期合成。',
      parameters: objectSchema({
        id: { type: 'string', description: '要恢复的记忆 ID，例如 mem-1a2b3c4d' },
      }, ['id']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        if (typeof args.id !== 'string' || args.id.trim() === '') throw new Error('id 必须是非空字符串');
        const result = await store.restore(args.id);
        if (!result.changed) return `记忆 ${args.id} 本来就是活动状态，未重复处理。`;
        const overflowNote = result.overflowArchived > 0
          ? `\n- 容量上限：恢复后有 ${result.overflowArchived} 条低活跃记忆被移入冷库（${(result.overflowIds ?? []).join(', ')}）`
          : '';
        return `已恢复短期记忆 ${result.entry.id}\n- 概述: ${result.entry.summary || '（无概述）'}\n已重新参与搜索、索引和长期记忆合成。${overflowNote}`;
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_summary_rollback',
      description: '把私人工作区的长期记忆回滚到 summary_history 里的某个版本。回滚前会先归档当前版本，回滚本身也可再回滚；回滚后进入 manual 冻结，需显式恢复 auto。',
      parameters: objectSchema({
        version: { type: 'string', description: '摘要版本号，例如 3 或 0003' },
      }, ['version']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const result = await store.rollbackSummary(args.version);
        if (!result.changed) return `长期记忆已经是版本 ${result.version} 的内容，未改动。`;
        return `长期记忆已回滚到版本 ${result.version}（${result.bytes} 字节）。当前更新方式为 manual（已冻结自动演化）；原来的版本已归档成新版本。`;
      },
    }), { when: workspaceOnly });
    toolCtx.tools.register(textTool({
      name: 'memory_update',
      description: '修改一条短期记忆（正文、概述、标签、引文，以及 v2.1 的分类/情感分/推断依据/关联）。修改前自动留快照，可用 memory_history 查看、memory_revert 回退。',
      parameters: objectSchema({
        id: { type: 'string', description: '要修改的记忆 ID' },
        content: { type: 'string', description: '新的正文；省略则不修改' },
        summary: { type: 'string', description: '新的概述；省略则不修改' },
        tags: { type: 'string', description: '新的标签，逗号分隔；省略则不修改' },
        quote: { type: 'string', description: '新的原话引文；省略则不修改' },
        category: { type: 'string', description: '分类 ID，例如 relation.boundary；省略则不修改' },
        affect: { type: 'number', description: '情感分 0~5；省略则不修改' },
        importance: { type: 'number', description: '重要度 0~3；省略则不修改' },
        evidenceType: { type: 'string', description: 'fact 或 inference；省略则不修改' },
        inferenceBasis: { type: 'string', description: '推断依据（evidenceType=inference 时必填）' },
        confidence: { type: 'number', description: '可信度 0~100（或 0~1）；省略则不修改' },
        related: { type: 'string', description: '关联的记忆 ID，逗号分隔；省略则不修改' },
        reason: { type: 'string', description: '修改原因，写入历史快照' },
      }, ['id']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const patch = {};
        for (const key of ['content', 'summary', 'tags', 'quote', 'category', 'affect', 'importance', 'evidenceType', 'inferenceBasis', 'confidence']) {
          if (args[key] !== undefined) patch[key] = args[key];
        }
        if (args.related !== undefined) {
          patch.related = String(args.related ?? '').split(/[,，\s]+/).filter(Boolean);
        }
        if (Object.keys(patch).length === 0) throw new Error('至少要提供一个要修改的字段');
        const result = await store.update(args.id, patch, args.reason ?? '')
          .catch((error) => {
            if (error?.code === 'TOMBSTONED') {
              throw new Error(`正文与已删除事实相同（${error.memoryId}），请先 memory_restore("${error.memoryId}")。`);
            }
            throw error;
          });
        if (!result.changed) return `记忆 ${args.id} 内容没有变化，未写入。`;
        return `已更新短期记忆 ${result.entry.id}\n- 改动字段: ${result.fields.join(', ')}\n- 修改前内容已存入修改历史，可用 memory_revert("${result.entry.id}") 回退。`;
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_history',
      description: '查看一条短期记忆的修改历史（每次修改前的快照），用于确认改动和选择要回退的版本。',
      parameters: objectSchema({
        id: { type: 'string', description: '记忆 ID' },
      }, ['id']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const list = await store.revisions(args.id);
        if (list.length === 0) return `记忆 ${args.id} 没有修改历史。`;
        const lines = list.map((record, index) => {
          const fields = Array.isArray(record.changed) ? record.changed.join('/') : '';
          return `${index + 1}. ${record.ts} · ${fields}${record.reason ? ` · ${record.reason}` : ''} · 概述「${record.previous.summary ?? ''}」`;
        });
        return `记忆 ${args.id} 共 ${list.length} 条修改历史：\n${lines.join('\n')}`;
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_revert',
      description: '把一条短期记忆回退到某次修改之前的内容。省略 version 时回退最近一次修改。',
      parameters: objectSchema({
        id: { type: 'string', description: '记忆 ID' },
        version: { type: 'string', description: '修改历史里的序号（从 1 开始）；省略则回退最近一次' },
      }, ['id']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const result = await store.revert(args.id, args.version);
        return `已回退短期记忆 ${result.entry.id}（版本 ${result.version}）\n- 概述: ${result.entry.summary || '（无概述）'}`;
      },
    }), { when: workspaceOnly });
  
    toolCtx.tools.register(textTool({
      name: 'memory_trace',
      description: '查看一条短期记忆的溯源信息：来源会话、轮次、原话引文，并校验引文指纹是否与写入时一致。',
      parameters: objectSchema({
        id: { type: 'string', description: '记忆 ID' },
      }, ['id']),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        // v2.0：已删除条目的正文、引文和来源坐标不再通过溯源接口暴露。
        const entry = await store.get(args.id, true);
        if (!entry) throw new Error(`没有找到记忆 ${args.id}`);
        if (entry.status === 'deleted') {
          return [
            `记忆 ${entry.id} 已被删除（${entry.deletedAt || '时间未知'}）。`,
            '- 正文、引文、指纹和来源坐标对检索/溯源接口不可见。',
            `- 如需重新启用，请用 memory_restore("${entry.id}")（会同时恢复它的可检索性）。`,
          ].join('\n');
        }
        const report = await buildTraceReport(entry, sessionQueryService, config.privateWorkspace);
        const verdict = report.levels.quoteHash;
        const label = {
          verified: '引文指纹一致（仅证明引文未被改写，不等于语义已验证）',
          'missing-quote': '没有记录引文（旧条目或不带溯源的写入）',
          'missing-hash': '缺少引文指纹',
          mismatch: '引文与指纹不一致，可能被手工改写',
        }[verdict];
        const lines = [
          `记忆 ${entry.id}`,
          `- 创建: ${entry.createdAt}`,
          `- 状态: ${entry.status === 'deleted' ? 'deleted' : 'active'}`,
          `- 溯源: ${entry.trace || '（未记录）'}`,
          `- 引文: ${entry.quote || '（未记录）'}`,
          `- 引文哈希: ${entry.quoteHash || '（未记录）'}`,
          `- 指纹校验: ${verdict} · ${label}`,
          `- 会话存在: ${report.levels.session}`,
          `- 坐标命中: ${report.levels.location}`,
          `- 正文支持: ${report.levels.support}`,
          `- 综合: ${report.overall}`,
        ];
        if (report.details.length > 0) lines.push(`- 说明: ${report.details.join('；')}`);
        return lines.join('\n');
      },
    }), { when: workspaceOnly });

    /* -------------------- v2.1：共同回忆录 / 深度记忆 / 分类 / 生命周期 -------------------- */

    toolCtx.tools.register(textTool({
      name: 'memory_memoir',
      description: '共同回忆录：按时间顺序记录双方有意义的交流、生活趣事、特殊时刻、共同经历、约定与相处方式变化。与结构化记忆相互关联（用 mem-xxxxxxxx 关联），不重复存储正文。',
      parameters: objectSchema({
        action: { type: 'string', description: 'list（默认）/ get / add / update / followup / archive / restore / history' },
        id: { type: 'string', description: '回忆录 ID，例如 mm-1a2b3c4d' },
        title: { type: 'string', description: '标题（add 必填）' },
        at: { type: 'string', description: '发生时间（ISO 或对话里的日期）' },
        background: { type: 'string', description: '背景' },
        course: { type: 'string', description: '经过（可含原话）' },
        followup: { type: 'string', description: '后续发展' },
        quote: { type: 'string', description: '用户原话' },
        related: { type: 'string', description: '关联的短期记忆 ID，多个用逗号分隔' },
        affect: { type: 'number', description: '情感分 0~5' },
        category: { type: 'string', description: '分类 ID，默认 relation.memory' },
        limit: { type: 'number', description: 'list 返回条数，默认 20' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const action = String(args.action ?? 'list').toLowerCase();
        const idList = typeof args.related === 'string'
          ? args.related.split(/[,，\s]+/).filter(Boolean)
          : [];
        if (action === 'list') {
          const limit = Math.max(1, Math.min(100, Number(args.limit ?? 20)));
          const items = await memoir.list();
          if (items.length === 0) return '共同回忆录还是空的（还没有值得记下的共同经历）。';
          const shown = items.slice(-limit);
          const lines = shown.map((item) => {
            const node = item.category ? categoryPath(item.category) : '';
            return `- ${item.id} · ${String(item.at).slice(0, 10)}${node ? ` · ${node}` : ''} · 情感${item.affect} · ${item.title}${(item.related ?? []).length ? ` · 关联 ${item.related.join(',')}` : ''}`;
          });
          return `共同回忆录共 ${items.length} 条，最近 ${shown.length} 条：\n${lines.join('\n')}`;
        }
        if (action === 'history') {
          const list = await memoir.history(Number(args.limit ?? 20));
          return list.length === 0 ? '回忆录还没有历史版本。' : list.map((item) => `${item.version}. ${item.at} · ${item.action} ${item.id}`).join('\n');
        }
        if (action === 'get') {
          if (!args.id) throw new Error('get 需要 id');
          const item = await memoir.get(args.id);
          if (!item) throw new Error(`没有找到回忆录 ${args.id}`);
          return [
            `# ${item.title}（${item.id}）`,
            `- 时间: ${item.at}`,
            `- 分类: ${item.category ? categoryPath(item.category) : '未分类'}`,
            `- 情感分: ${item.affect}`,
            `- 关联: ${(item.related ?? []).join(', ') || '无'}`,
            item.background ? `- 背景:\n  ${item.background.replace(/\n/g, '\n  ')}` : '',
            item.course ? `- 经过:\n  ${item.course.replace(/\n/g, '\n  ')}` : '',
            item.followup ? `- 后续:\n  ${item.followup.replace(/\n/g, '\n  ')}` : '',
            item.quote ? `- 原话: ${item.quote}` : '',
          ].filter(Boolean).join('\n');
        }
        if (action === 'add') {
          const result = await memoir.add({
            title: args.title,
            at: args.at,
            background: args.background,
            course: args.course,
            followup: args.followup,
            quote: args.quote,
            related: idList,
            affect: args.affect,
            category: args.category ?? 'relation.memory',
          });
          if (result.duplicate) return `已存在相同回忆（${result.item.id}），未重复写入。`;
          return `已写入共同回忆 ${result.item.id}：${result.item.title}`;
        }
        if (action === 'update') {
          if (!args.id) throw new Error('update 需要 id');
          const patch = {};
          for (const key of ['title', 'at', 'background', 'course', 'followup', 'quote', 'category', 'affect']) {
            if (args[key] !== undefined) patch[key] = args[key];
          }
          if (args.related !== undefined) patch.related = idList;
          const result = await memoir.update(args.id, patch, 'tool-update');
          return result.changed ? `已更新回忆 ${args.id}，改动字段：${result.fields.join(', ')}` : `回忆 ${args.id} 内容没有变化。`;
        }
        if (action === 'followup') {
          if (!args.id) throw new Error('followup 需要 id');
          if (!args.followup && !args.course) throw new Error('followup 需要 followup 文本');
          const result = await memoir.appendFollowup(args.id, args.followup ?? args.course, 'tool-followup');
          return result.changed ? `已为回忆 ${args.id} 追加后续。` : `回忆 ${args.id} 没有变化。`;
        }
        if (action === 'archive' || action === 'restore') {
          if (!args.id) throw new Error(`${action} 需要 id`);
          const result = action === 'archive'
            ? await memoir.archive(args.id, 'tool-archive')
            : await memoir.restore(args.id);
          return result.changed ? `已${action === 'archive' ? '归档' : '恢复'}回忆 ${args.id}。` : `回忆 ${args.id} 状态没有变化。`;
        }
        throw new Error('未知的回忆录操作');
      },
    }), { when: workspaceOnly });

    toolCtx.tools.register(textTool({
      name: 'memory_deep',
      description: '深度记忆机制：查看状态、查看待处理回合、立即跑一次增量深度提取，或触发一次跨会话深度整合（补全/去重/合并/纠错/历史变化）。',
      parameters: objectSchema({
        action: { type: 'string', description: 'status（默认）/ pending / run / consolidate' },
        reason: { type: 'string', description: '运行原因，只用于日志' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const action = String(args.action ?? 'status').toLowerCase();
        if (action === 'status') {
          const status = await deep.status();
          const lines = [
            '## 深度记忆状态',
            `- 开关: enabled=${status.enabled} incremental=${status.incrementalEnabled} consolidation=${status.consolidationEnabled}`,
            `- 游标会话: ${status.cursors} · 已处理切片: ${status.processedSlices} · 待处理回合计数: ${status.pendingTurns}`,
            `- 累计: 回合 ${status.totals?.turns ?? 0} · 新增 ${status.totals?.memories ?? 0} · 更新 ${status.totals?.updated ?? 0} · 合并 ${status.totals?.merged ?? 0} · 回忆 ${status.totals?.memoir ?? 0} · 失效 ${status.totals?.invalidated ?? 0} · 过期 ${status.totals?.expired ?? 0}`,
            `- 上次整合: ${status.consolidation?.lastRunAt ?? '从未'}（${status.consolidation?.lastBatch?.reason ?? '-'}）`,
            `- 周期整合(2.4.2): 待处理新增 ${status.consolidation?.pending ?? status.consolidation?.queue?.length ?? 0} 条 · 批次大小 ${config.deepConsolidationBatchSize ?? 15} · 今日批次 ${(status.consolidation?.batchesToday?.count ?? 0)}/${config.deepConsolidationRunsPerDay ?? 2} · 延期 ${status.consolidation?.deferred?.length ?? 0} 条${status.consolidation?.failure ? ` · 最近失败 ${status.consolidation.failure.code ?? 'UNKNOWN'}` : ''}`,
            `- 分类覆盖: 已填 ${Object.values(status.coverage?.counts ?? {}).filter((n) => n > 0).length}/${Object.keys(status.coverage?.counts ?? {}).length}`,
            `- 共同回忆录: ${status.memoir ? `${status.memoir.active} 条（关联 ${status.memoir.linked}，归档 ${status.memoir.archived}）` : '未启用'}`,
          ];
          if (status.lastError) lines.push(`- 最近错误: ${status.lastError}`);
          for (const run of status.lastRuns ?? []) {
            lines.push(`- 运行 ${run.at} · ${run.reason} · 新增 ${run.added ?? 0} · 更新 ${run.updated ?? 0} · 合并 ${run.merged ?? 0} · 回忆 ${run.memoir ?? 0}${run.error ? ` · 错误 ${run.error}` : ''}`);
          }
          return lines.join('\n');
        }
        if (action === 'pending') {
          const info = await deep.pending();
          if (!info.ok) return `无法统计待处理回合：${info.reason}`;
          const lines = info.sessions.map((session) => `- ${session.header.id} · 待处理 ${session.turns.length} 回合（从 turn ${session.turns[0].turn} 起）`);
          return `待处理会话 ${info.sessions.length} 个，共 ${info.pendingTurns} 回合。\n${lines.join('\n') || '（没有待处理回合）'}`;
        }
        if (action === 'run') {
          const result = await deep.runIncremental(args.reason ?? 'tool');
          if (result.skipped) return `未运行：${result.reason}`;
          if (result.ok === false) return `运行失败：${result.error}`;
          const run = result.run;
          return `深度增量提取完成：会话 ${run.sessions} · 回合 ${run.turns} · 新增 ${run.added} · 更新 ${run.updated} · 回忆 ${run.memoir}${run.errors?.length ? ` · 错误 ${run.errors.slice(0, 3).join('；')}` : ''}`;
        }
        if (action === 'consolidate') {
          // 2.4.2：手动处理一个批次（优先重试延期批次），不受每日额度与退避限制；每批最多 2 次底层请求。
          const result = await deep.runConsolidation('tool');
          if (result.skipped) return `未运行：${result.reason}`;
          if (result.ok === false) return `整合批次失败：${result.error}（请求 ${result.requests ?? 0} 次）${result.code ? ` [${result.code}]` : ''}`;
          const run = result.run ?? {};
          return `深度整合批次完成：${run.size ?? 0} 条新增 · 关联 ${run.links ?? 0} · 替代 ${run.superseded ?? 0} · 重复记录 ${run.duplicates ?? 0} · 建议 ${run.suggestions ?? 0}${run.noChanges ? ' · 无需修改' : ''} · 请求 ${run.requests ?? 0} 次 · 耗时 ${run.durationMs ?? 0}ms${run.errors?.length ? ` · 错误 ${run.errors.slice(0, 3).join('；')}` : ''}`;
        }
        throw new Error('未知的深度记忆操作');
      },
    }), { when: workspaceOnly });

    toolCtx.tools.register(textTool({
      name: 'memory_taxonomy',
      description: '查看六大分类体系与覆盖情况，给一条记忆指定分类，或对一批未分类记忆按正文自动归类。',
      parameters: objectSchema({
        action: { type: 'string', description: 'tree（默认）/ coverage / assign / classify' },
        id: { type: 'string', description: '要指定分类的记忆 ID' },
        category: { type: 'string', description: '分类 ID 或中文路径，例如 identity.preference' },
        limit: { type: 'number', description: 'classify 一次最多处理的条数，默认 20' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const action = String(args.action ?? 'tree').toLowerCase();
        if (action === 'tree') return `## 长期记忆分类体系\n${renderTaxonomyTree()}`;
        if (action === 'coverage') {
          const active = await store.listActive();
          const { counts, missing } = coverageOf(active);
          const filled = Object.entries(counts).filter(([, count]) => count > 0).map(([id, count]) => `- ${categoryPath(id)}：${count}`).join('\n') || '（没有任何分类被填上）';
          return `## 分类覆盖\n${filled}\n\n空分类（${missing.length}）：${missing.map((id) => categoryPath(id)).join('、') || '无'}`;
        }
        if (action === 'assign') {
          if (!args.id) throw new Error('assign 需要 id');
          const category = normalizeCategory(args.category);
          if (!category) throw new Error(`无法识别分类：${args.category ?? '(空)'}`);
          const result = await store.update(args.id, { category }, 'taxonomy-assign');
          return result.changed ? `已把 ${args.id} 归入「${categoryPath(category)}」。` : `${args.id} 已经是这个分类。`;
        }
        if (action === 'classify') {
          const limit = Math.max(1, Math.min(100, Number(args.limit ?? 20)));
          const active = await store.listActive();
          const pending = active.filter((entry) => !entry.category).slice(0, limit);
          if (pending.length === 0) return '没有未分类的活动记忆。';
          const done = [];
          const skipped = [];
          for (const entry of pending) {
            const guess = classifyText({ text: `${entry.summary}\n${entry.content}`, tags: entry.tags });
            if (!guess.id) { skipped.push(entry.id); continue; }
            await store.update(entry.id, { category: guess.id }, 'taxonomy-auto');
            done.push(`${entry.id} → ${guess.id}（${categoryPath(guess.id)}，置信 ${guess.confidence}）`);
          }
          return `自动归类 ${done.length} 条${skipped.length > 0 ? `，无法判断 ${skipped.length} 条：${skipped.join(', ')}` : ''}\n${done.join('\n')}`;
        }
        throw new Error('未知的分类操作');
      },
    }), { when: workspaceOnly });

    toolCtx.tools.register(textTool({
      name: 'memory_lifecycle',
      description: '记忆生命周期：合并多条记忆、标记某条失效、或声明一条新记忆替代旧记忆（旧条目转历史，仍可回忆）。',
      parameters: objectSchema({
        action: { type: 'string', description: 'merge / invalidate / supersede' },
        ids: { type: 'string', description: 'merge 用：要合并的记忆 ID，逗号分隔' },
        id: { type: 'string', description: 'invalidate 用：要标记失效的记忆 ID' },
        oldId: { type: 'string', description: 'supersede 用：被替代的旧记忆 ID' },
        newId: { type: 'string', description: 'supersede 用：替代它的新记忆 ID' },
        summary: { type: 'string', description: 'merge 用：合并后的概述' },
        content: { type: 'string', description: 'merge 用：合并后的正文（省略则按来源拼接）' },
        category: { type: 'string', description: 'merge 用：合并后的分类' },
        reason: { type: 'string', description: '原因' },
      }),
      async execute(args, exec) {
        refreshConfig();
        assertToolAccess(exec.agent);
        const action = String(args.action ?? '').toLowerCase();
        if (action === 'merge') {
          const ids = String(args.ids ?? '').split(/[,，\s]+/).filter(Boolean);
          if (ids.length < 2) throw new Error('merge 至少需要两条记忆 ID');
          const result = await deep.mergeEntries(ids, { reason: args.reason ?? 'tool-merge' });
          if (!result.merged) throw new Error(`未合并：${result.reason}`);
          await queueMemoryForLiveAgents({ reason: 'lifecycle-merge' });
          return `已合并 ${result.mergedFrom.join(', ')} → ${result.entry.id}\n- 概述: ${result.entry.summary}\n- 来源条目已转为历史（仍可回忆，可回退）。`;
        }
        if (action === 'invalidate') {
          if (!args.id) throw new Error('invalidate 需要 id');
          const result = await store.invalidate(args.id, args.reason ?? 'tool-invalidate');
          await queueMemoryForLiveAgents({ reason: 'lifecycle-invalidate' });
          return result.changed ? `已把 ${args.id} 标记为失效（不删除，仍可回忆）。` : `${args.id} 已经是失效状态。`;
        }
        if (action === 'supersede') {
          if (!args.oldId || !args.newId) throw new Error('supersede 需要 oldId 与 newId');
          await store.supersede(args.oldId, args.newId, args.reason ?? 'tool-supersede');
          await queueMemoryForLiveAgents({ reason: 'lifecycle-supersede' });
          return `已建立替代关系：${args.oldId}（历史） → ${args.newId}（当前）。`;
        }
        throw new Error('未知的生命周期操作');
      },
    }), { when: workspaceOnly });
    diagnostics.tools = 20;
    void writeDiagnostics();
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], registerTools);
  } else {
    registerTools(ctx);
  }


  // 自动 curator 的会话查询服务。DSH 桌面 profile 默认挂载 session-query-sqlite。
  const attachSessionQuery = (queryCtx) => {
    sessionQueryService = queryCtx?.sessionQuery ?? null;
    if (!sessionQueryService) return;
    curator.sessionQuery = sessionQueryService;
    diagnostics.curatorAvailable = true;
    refreshCurator();
    void writeDiagnostics();
    void curator.start().catch((error) => logWarn(ctx, '启动 Curator 扫描失败', error));
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionQuery'], attachSessionQuery);
  } else if (ctx.get?.('sessionQuery')) {
    attachSessionQuery({ sessionQuery: ctx.get('sessionQuery') });
  }

  ctx.on('agent/created', async ({ agent }) => {
    try {
      if (isRootWorkspaceAgent(agent, config.privateWorkspace)) {
        lastRootAgent = agent;
        refreshCurator();
        void curator.onEarlyEvent('new-root-session').catch((error) => logWarn(ctx, 'Curator 提前触发失败', error));
      }
      await ensureInjected(agent);
    } catch (error) {
      logWarn(ctx, '新会话注入失败', error);
    }
  });

  // 每轮结束后检查记忆是否变化；未变化时不重复追加。同时累计 Curator 待整理回合。
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'compaction/start' || event?.type === 'compaction/end') {
      if (session?.header && isRootWorkspaceSession(session.header, config.privateWorkspace)) {
        const compactionId = event?.data?.compactionId ? String(event.data.compactionId) : '';
        const previous = compactionPending.get(session.id);
        compactionPending.set(session.id, {
          at: Date.now(),
          compactionId: compactionId || previous?.compactionId || '',
        });
        if (event.type === 'compaction/end') {
          const agent = ctx.get?.('agents')?.get?.(session.id);
          if (agent) {
            const pendingInfo = compactionPending.get(session.id);
            // 兜底：若压缩发生在 pre-step 之后，至少让下一个 step/下一轮拿到最新完整记忆。
            void ensureInjected(agent, {
              forceFull: true,
              reason: 'post-compaction',
              compactionId: pendingInfo?.compactionId ?? '',
            }).catch((error) => logWarn(ctx, '压缩后记忆兜底排队失败', error));
          }
        }
      }
      return;
    }
    if (event?.type !== 'turn/end') return;
    try {
      const agents = ctx.get?.('agents');
      const agent = agents?.get?.(session?.id);
      if (!agent) return;
      if (isRootWorkspaceAgent(agent, config.privateWorkspace)) {
        lastRootAgent = agent;
        refreshCurator();
        void curator.onTurnEnd().catch((error) => logWarn(ctx, 'Curator 回合累计失败', error));
        // v2.2：深度记忆计数只统计本工作区的根会话；其他工作区/子代理的 turn/end 不再污染计数。
        try {
          deep.onTurnEnd();
          scheduleDeepWork();
        } catch (error) {
          logWarn(ctx, '深度记忆轮末触发失败', error);
        }
      }
      void (async () => {
        await settleHits(agent, event.data?.turn);
        await ensureInjected(agent, { turn: event.data?.turn });
        // 记忆是工作区级的：其他存活根会话也要在下次请求前看到变化。
        await queueMemoryForLiveAgents({
          excludeSessionId: agent.session.id,
          reason: 'workspace-sync',
        });
      })().catch((error) => logWarn(ctx, '轮末记忆快照刷新失败', error));
    } catch (error) {
      logWarn(ctx, '轮末检查失败', error);
    }
  });

  // DSH 原生压缩会遮蔽旧记忆快照；压缩结束后在下一次 pre-step 重新注入最新完整长期记忆。
  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload?.agent;
    const messages = payload?.messages ?? [];
    const modelSelection = payload?.modelSelection;
    const signal = payload?.signal;
    let decision = await next();
    if (decision?.kind === 'reject') return decision;
    if (signal?.aborted) return decision;

    // 渠道门禁只在私人工作区根会话生效：其他工作区/子代理既无私人记忆，也不该被提示打扰。
    if (!isRootWorkspaceAgent(agent, config.privateWorkspace)) {
      if (agent?.session?.id && compactionPending.has(agent.session.id)) {
        try {
          decision = await injectAfterCompaction(agent, messages, decision);
        } catch (error) {
          logWarn(ctx, '压缩后长期记忆重注入失败', error);
        }
      }
      return decision;
    }

    // v2.2.1：以"本次请求实际使用的模型选择"判定聊天渠道（不看记忆配置、不猜模型名）。
    const verdict = chatGateOf(agent, modelSelection);
    const sessionId = agent?.session?.id ?? '';
    if (!verdict.allowed) {
      // 1) 先剥离本轮待发送的插件私有消息，确保它们不会被发出去。
      decision = stripPrivateMessages(decision);
      clearPendingPrivate(agent);
      // 2) 历史里已存在私人记忆，或无法确认（读取异常/结构异常）→ 阻止向未授权渠道发送。
      const history = sessionId ? privateHistoryOf(agent) : { state: HISTORY_STATE.UNKNOWN, reason: 'no-session' };
      if (history.state !== HISTORY_STATE.ABSENT) {
        const state = channelState.get(sessionId) ?? {};
        channelState.set(sessionId, {
          ...state,
          blockedAt: new Date().toISOString(),
          blockedReason: verdict.reason,
          historyState: history.state,
          historyReason: history.reason,
        });
        logWarn(ctx, `已阻止向未授权渠道发送私人记忆上下文（${describeVerdict(verdict)}；历史=${history.state}）`);
        void retrievalLog.record({
          trigger: 'channel', sessionId, injected: false, selected: 0,
          degraded: true, errorCode: 'CHANNEL_HISTORY_BLOCKED', skippedReason: verdict.reason,
        }).catch(() => {});
        return { kind: 'reject' };
      }
      // 3) 历史干净：允许正常聊天，只给一次简短的非私人提示。
      const state = channelState.get(sessionId) ?? {};
      if (sessionId && !state.noticeSent) {
        channelState.set(sessionId, { ...state, noticeSent: true });
        const notice = createUserMessage({
          content: [{ type: 'text', text: CHANNEL_NOTICE }],
          source: { kind: 'feiyu-channel-notice', scope: 'workspace', form: 'notice' },
        });
        return { ...decision, messages: [...(decision.messages ?? []), notice] };
      }
      return decision;
    }

    if (agent?.session?.id && compactionPending.has(agent.session.id)) {
      try {
        decision = await injectAfterCompaction(agent, messages, decision);
      } catch (error) {
        logWarn(ctx, '压缩后长期记忆重注入失败', error);
      }
    }
    // 2.4.2：长期综合的唯一自动入口——真正的新根会话首次用户消息。
    // 宿主 agent/pre-step 的 turn/step 来自会话日志（turn/start、step/start），新会话首步固定为 1/1；
    // 旧会话重开、重启、压缩恢复、工具循环（step>1）、子代理与其他工作区都不会命中。不 await，首轮响应不等综合。
    if (sessionId && Number(payload?.turn) === 1 && Number(payload?.step) === 1) {
      try {
        const trigger = curator.onNewRootSession(sessionId);
        if (trigger && typeof trigger.catch === 'function') trigger.catch((error) => logWarn(ctx, '新会话长期综合检查失败', error));
      } catch (error) {
        logWarn(ctx, '新会话长期综合检查调度失败', error);
      }
    }
    // v2.3.2：首轮/每轮完整快照与增量的当前步兜底；不依赖 agent/created 与向量索引。
    try {
      decision = await syncMemoryForStep(agent, messages, decision, {
        signal,
        budgetMs: Math.max(200, Number(config.retrievalStepSyncTimeoutMs ?? 2500)),
      });
    } catch (error) {
      logWarn(ctx, '本步记忆同步兜底失败，继续自动召回', error);
    }
    if (signal?.aborted) return decision;
    // v2.2：按当前对话相关性追加"相关记忆"小节（只召回命中片段，不灌全量记忆）。
    try {
      decision = await appendRetrievalInjection(agent, messages, decision, modelSelection, signal, {
        turn: payload?.turn,
        step: payload?.step,
      });
    } catch (error) {
      logWarn(ctx, '相关性召回注入失败', error);
    }
    return decision;
  });

  ctx.on('agent/disposed', ({ agent } = {}) => {
    if (agent?.session?.id) {
      lastFlushTurn.delete(agent.session.id);
      compactionPending.delete(agent.session.id);
      hitCandidates.delete(agent.session.id);
      assistedTurnState.delete(agent.session.id);
    }
    if (agent && isRootWorkspaceAgent(agent, config.privateWorkspace)) {
      refreshCurator();
      void curator.onEarlyEvent('root-agent-disposed').catch((error) => logWarn(ctx, 'Curator 结束触发失败', error));
    }
  });

  ctx.on('session/disposed', (session) => {
    if (session?.header?.id) {
      lastFlushTurn.delete(session.header.id);
      compactionPending.delete(session.header.id);
      hitCandidates.delete(session.header.id);
      assistedTurnState.delete(session.header.id);
    }
    if (session?.header && isRootWorkspaceSession(session.header, config.privateWorkspace)) {
      void curator.onEarlyEvent('root-session-disposed').catch((error) => logWarn(ctx, 'Curator 会话结束触发失败', error));
    }
  });

  // 设置页接口只接受 DSH 自己的 Host/Origin + Cookie/Peer 认证；缺失即拒绝，绝不回退。
  ctx.inject?.(['webServer'], (webCtx) => {
    diagnostics.webServerInjected = true;
    diagnostics.auth = 'cookie-required';
    const currentConnection = () => {
      try {
        return ctx.get?.('connection') ?? webCtx.connection ?? null;
      } catch {
        return null;
      }
    };
    const authorize = (request) => {
      const connection = currentConnection();
      if (!connection?.admit) return { status: 503, error: 'auth-unavailable' };
      let admission;
      try {
        admission = connection.admit(request);
      } catch {
        return { status: 503, error: 'auth-unavailable' };
      }
      if (admission?.rejection) {
        return { status: admission.rejection, error: admission.rejection === 403 ? 'forbidden' : 'unauthorized' };
      }
      if (!admission?.peer) return { status: 401, error: 'unauthorized' };
      if (admission.peer?.principal?.kind !== 'owner') return { status: 403, error: 'forbidden' };
      return null;
    };
    const register = (routePath, handler) => {
      const route = { kind: 'exact', path: routePath, handler };
      try {
        if (typeof webCtx.effect === 'function') {
          webCtx.effect(() => webCtx.webServer.register(route), `dsh-memory-feiyu: ${routePath}`);
        } else {
          webCtx.webServer.register(route);
        }
        diagnostics.routes += 1;
      } catch (error) {
        diagnostics.errors.push(`${routePath}: ${String(error?.message ?? error)}`);
        logWarn(ctx, `注册记忆接口失败（${routePath}）`, error);
      }
    };

    const guarded = (action) => async (request, response) => {
      const method = request.method ?? 'POST';
      if (method !== 'POST') {
        return jsonReply(response, 405, { ok: false, error: 'method-not-allowed' });
      }
      const rejection = authorize(request);
      if (rejection) {
        return jsonReply(response, rejection.status, { ok: false, error: rejection.error });
      }
      if (request.headers?.[CLIENT_HEADER] !== CLIENT_VALUE) {
        return jsonReply(response, 403, { ok: false, error: 'client-required' });
      }
      const contentType = String(request.headers?.['content-type'] ?? '').toLowerCase();
      if (contentType && !contentType.includes('application/json')) {
        return jsonReply(response, 415, { ok: false, error: 'json-required' });
      }
      try {
        const body = await readJsonBody(request);
        const value = await action(body ?? {});
        jsonReply(response, 200, { ok: true, ...value });
      } catch (error) {
        jsonReply(response, 400, { ok: false, error: String(error?.message ?? error) });
      }
    };

    register(`${API_PREFIX}/diary`, guarded(async (body = {}) => {
      const entries = await memoir.list({ includeArchived: body.includeArchived === true });
      return { diary: readDiary(entries, body) };
    }));

    register(`${API_PREFIX}/state`, guarded(async (body = {}) => {
      if (body.mode === 'auto' || body.mode === 'manual') {
        await store.setSummaryMode(body.mode);
        await queueMemoryForLiveAgents({ reason: 'summary-mode' });
      }
      refreshConfig();
      const [active, deleted, archived, summary, stats, versions, versionInfo, recent, curatorStatus, summaryIndex, archiveSummary, dreamStatus, deepStatus] = await Promise.all([
        store.listActive(),
        store.listDeleted(),
        store.listArchived(),
        store.readSummary(),
        store.stats(),
        store.listSummaryVersions(),
        store.listSummaryVersionInfo(),
        store.recentEvents(3),
        curator.status(),
        store.summaryIndexReport(),
        store.archiveSummary(),
        dreaming.status(),
        deep.status().catch(() => ({ enabled: config.deepEnabled !== false, error: 'status-unavailable' })),
      ]);
      const slim = (entry) => ({
        id: entry.id,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt ?? entry.createdAt,
        summary: entry.summary,
        tags: Array.isArray(entry.tags) ? entry.tags : [],
        source: entry.source ?? '',
        context: entry.context ?? '',
        importance: entry.importance ?? 1,
        // 已删除条目的正文不在状态接口里返回：设置页只需要概述来确认是哪一条。
        content: entry.status === 'deleted' ? '' : (entry.content ?? ''),
        contentHidden: entry.status === 'deleted',
        status: entry.status ?? 'active',
        deletedAt: entry.deletedAt ?? '',
        deleteReason: entry.deleteReason ?? '',
        archivedAt: entry.archivedAt ?? '',
        archiveReason: entry.archiveReason ?? '',
        trace: entry.trace ?? '',
        quote: entry.status === 'deleted' ? '' : (entry.quote ?? ''),
        sourceType: entry.sourceType ?? '',
        curatorOp: entry.curatorOp ?? '',
        mergedFrom: Array.isArray(entry.mergedFrom) ? entry.mergedFrom : [],
        category: entry.category ?? '',
        categoryPath: entry.category ? categoryPath(entry.category) : '',
        affect: entry.affect ?? 0,
        evidenceType: entry.evidenceType ?? 'fact',
        inferenceBasis: entry.inferenceBasis ?? '',
        confidence: entry.confidence ?? 100,
        validity: entry.validity ?? 'current',
        validityState: validityOf(entry),
        validityReason: entry.validityReason ?? '',
        validUntil: entry.validUntil ?? '',
        supersedes: entry.supersedes ?? '',
        supersededBy: entry.supersededBy ?? '',
        related: Array.isArray(entry.related) ? entry.related : [],
        observedAt: entry.observedAt ?? '',
        significance: scoreSignificance(entry).total,
      });
      const ranked = rankByActivity(active, usage.all(), { now: Date.now(), halfLifeDays: config.usageHalfLifeDays });
      const activityById = {};
      for (const entry of ranked) activityById[entry.id] = entry.activity;
      return {
        version: PACKAGE_VERSION,
        active: ranked.map((entry) => ({ ...slim(entry), activity: entry.activity, activityLabel: describeActivity(entry.activity) })),
        deleted: deleted.map((entry) => ({ ...slim(entry), activity: activityById[entry.id] ?? null })),
        archivedCount: archived.length,
        archivedActiveCount: archived.filter((entry) => entry.status !== 'deleted').length,
        archive: archiveSummary,
        summaryText: summary,
        summaryHash: stats.summaryHash,
        privateWorkspace: config.privateWorkspace,
        summaryBytes: byteLength(summary),
        summaryMode: stats.summaryMode,
        longTerm: {
          version: stats.summaryVersion,
          bytes: stats.summaryBytes,
          locks: stats.longTermLocks,
          forgotten: stats.longTermForgotten,
          lockErrors: stats.longTermLockErrors,
          indexOk: summaryIndex.ok,
          indexMissing: summaryIndex.missing.length,
          indexExtra: summaryIndex.extra.length,
          indexMismatched: summaryIndex.mismatched.length,
        },
        longTermLocks: lockSummaries(summary),
        longTermForgottenList: store.longTermForgotten(),
        tombstoneCount: stats.tombstoneCount,
        parseErrors: stats.parseErrors,
        parseErrorDetails: stats.parseErrorDetails,
        stateRecovered: stats.stateRecovered,
        versions,
        versionInfo,
        recent,
        curator: curatorStatus,
        core: {
          ...core.stats(),
          items: core.list(),
          maxBytes: config.coreMaxBytes,
          enabled: config.coreEnabled !== false,
        },
        usage: usage.stats(),
        activity: {
          halfLifeDays: config.usageHalfLifeDays,
          dailyHitCap: config.usageDailyHitCap,
          graceHours: config.activityGraceHours,
          // observe：命中只观察，不参与自动归档；enforce 才会用命中影响淘汰。
          mode: store.hitStatsMode,
          drivesArchiving: store.hitStatsMode === 'enforce',
        },
        dreaming: {
          ...dreamStatus,
          runs: (dreamStatus.recentRuns ?? []).map((run) => ({ ...run })),
        },
        // v2.1：深度记忆 / 共同回忆录 / 分类覆盖 / 召回注入
        deep: deepStatus,
        memoir: {
          enabled: config.memoirEnabled !== false && config.deepMemoirEnabled !== false,
          ...(await memoir.stats().catch(() => ({ total: 0, active: 0, archived: 0, linked: 0, bytes: 0 }))),
          maxItems: null, analysisWindow: config.memoirMaxItems,
          recent: (await memoir.list().catch(() => [])).slice(-10).map((item) => ({
            id: item.id,
            at: item.at,
            title: item.title,
            affect: item.affect,
            category: item.category,
            related: item.related ?? [],
          })),
        },
        taxonomy: coverageOf(ranked),
        retrieval: {
          enabled: config.retrievalEnabled !== false,
          maxBytes: config.retrievalMaxBytes,
          maxTokens: config.retrievalMaxTokens,
          topK: config.retrievalTopK,
          minScore: config.retrievalMinScore,
        },
        memoryRoute: routeState.current,
        history: {
          rebuild: await readHistoryRebuildStatus(),
          rootSessions: curatorStatus.rootSessions ?? null,
          curatorPendingTurns: curatorStatus.pendingTurns ?? null,
          curatorBaselineSkipped: curatorStatus.baselineSkipped ?? null,
          deepPendingTurns: Number(deepStatus?.pendingTurns ?? 0),
        },
        runtime: {
          packageVersion: PACKAGE_VERSION,
          sourceHash: diagnostics.sourceHash,
          startedAt: diagnostics.startedAt,
          status: diagnostics.status,
          applyCompleted: diagnostics.applyCompleted,
          errors: Array.isArray(diagnostics.errors) ? diagnostics.errors : [],
        },
        channel: {
          allowlist: MEMORY_PROVIDER_ALLOWLIST,
          background: routeState.current,
          blockedSessions: [...channelState.values()].filter((item) => item.allowed === false && item.blockedAt).length,
          unverifiedSessions: [...channelState.values()].filter((item) => item.verified === false).length,
        },
        assisted: {
          enabled: config.assistedEnabled === true,
          shadow: config.assistedShadow === true,
          triggerMode: config.assistedTriggerMode,
          provider: assistedRouteState.current,
          providerAllowlist: ASSISTED_PROVIDER_ALLOWLIST,
          model: config.assistedModel,
          reasoningEffort: config.assistedReasoningEffort,
          poolMax: config.assistedPoolMax,
          maxSelect: config.assistedMaxSelect,
          maxOutputTokens: config.assistedMaxOutputTokens,
          timeoutMs: config.assistedTimeoutMs,
          maxConcurrent: config.assistedMaxConcurrent,
          breakerThreshold: config.assistedBreakerThreshold,
          breakerCooldownMs: config.assistedBreakerCooldownMs,
          contextEnabled: config.assistedContextEnabled === true,
          contextChars: config.assistedContextChars,
          health: assistedRetrieval.health(),
        },
        embedding: (() => {
          try {
            return {
              enabled: config.embeddingEnabled === true,
              ...(typeof embeddingClient.available === 'function' ? embeddingClient.available() : {}),
              ...(typeof embeddingClient.diagnostics === 'function' ? embeddingClient.diagnostics() : {}),
              index: vectorIndex.status,
              retriever: vectorRetriever.diagnostics(),
              readiness: {
                readyAt: vectorReadyAt,
                lastDegradedAt: vectorLastDegradedAt,
                lastDegradedReason: vectorLastDegradedReason,
                rebuilding: vectorRebuildActive,
                syncRunning: vectorSyncRunning,
                syncRequested: vectorSyncRequested,
              },
            };
          } catch (error) {
            return { enabled: config.embeddingEnabled === true, error: String(error?.message ?? error).slice(0, 160) };
          }
        })(),
        retrievalDiagnostics: {
          counters: { ...retrievalLog.counters },
          funnel: {
            queries: retrievalLog.counters.autoQueries,
            results: retrievalLog.counters.autoResults,
            candidates: retrievalLog.counters.autoCandidates,
            kept: retrievalLog.counters.autoKept,
            rendered: retrievalLog.counters.autoRendered,
            renderedItems: retrievalLog.counters.autoRenderItems,
            renderedTokens: retrievalLog.counters.autoRenderTokens,
            queued: retrievalLog.counters.autoQueued,
            queuedItems: retrievalLog.counters.autoQueuedItems,
            queuedTokens: retrievalLog.counters.autoQueuedTokens,
            requestConsumed: 'unknown',
          },
        },
        effectiveConfig: { ...config },
        limits: {
          maxActiveMemories: config.maxActiveMemories,
          rawArchiveMaxBytes: config.rawArchiveMaxBytes,
          coreMaxItems: config.coreMaxItems,
          coreMaxBytes: config.coreMaxBytes,
          coreItemMaxBytes: config.coreItemMaxBytes,
          archiveRecallLimit: config.archiveRecallLimit,
        },
      };
    }));
    register(`${API_PREFIX}/update`, guarded(async (body) => {
      const patch = {};
      for (const key of ['content', 'summary', 'tags', 'quote', 'category', 'affect', 'importance', 'evidenceType', 'inferenceBasis', 'confidence', 'related', 'validity', 'validUntil', 'supersedes']) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      if (Object.keys(patch).length === 0) throw new Error('没有需要修改的字段');
      const result = await store.update(body.id, patch, body.reason ?? '');
      await queueMemoryForLiveAgents({ reason: 'settings-update' });
      return { changed: result.changed, id: result.entry?.id ?? '', fields: result.fields ?? [] };
    }));
    register(`${API_PREFIX}/history`, guarded(async (body) => {
      const list = await store.revisions(body.id);
      return {
        id: body.id,
        revisions: list.map((record, index) => ({
          index: index + 1,
          version: record.rev ?? record.version ?? String(index + 1),
          rev: record.rev ?? '',
          ts: record.ts ?? '',
          reason: record.reason ?? '',
          changed: Array.isArray(record.changed) ? record.changed : [],
          summary: record.previous?.summary ?? '',
        })),
      };
    }));
    register(`${API_PREFIX}/revert`, guarded(async (body) => {
      const result = await store.revert(body.id, body.version);
      await queueMemoryForLiveAgents({ reason: 'settings-revert' });
      return { changed: result.changed, id: result.entry?.id ?? '', version: result.version };
    }));
    register(`${API_PREFIX}/forget`, guarded(async (body) => {
      const result = await store.forget(body.id, body.reason ?? '');
      let coreScrub = null;
      if (result.changed) {
        await store.scrubLongTermForDeleted([result.entry]).catch((error) => {
          logWarn(ctx, '设置页删除短期记忆后清洗长期记忆失败', error);
        });
        try {
          const [active, archived, deleted] = await Promise.all([store.listActive(), store.listArchived(), store.listDeleted()]);
          coreScrub = await core.scrubSources([result.entry.id], {
            activeIds: active.map((entry) => entry.id),
            archivedIds: archived.filter((entry) => entry.status !== 'deleted').map((entry) => entry.id),
            deletedIds: deleted.map((entry) => entry.id),
            longTermText: await store.readSummary(),
          });
        } catch (error) {
          logWarn(ctx, '设置页删除短期记忆后清洗浮动核心来源失败', error);
        }
      }
      await queueMemoryForLiveAgents({ reason: 'settings-forget' });
      const memoirScrub = result.changed ? await reconcileMemoirLinks() : null;
      return {
        changed: result.changed,
        alreadyDeleted: result.alreadyDeleted === true,
        id: result.entry?.id ?? '',
        coreScrub: coreScrub ? { updated: coreScrub.updated, removed: coreScrub.removed } : null,
        memoirScrub: memoirScrub ? { touched: memoirScrub.touched } : null,
      };
    }));
    register(`${API_PREFIX}/restore`, guarded(async (body) => {
      const result = await store.restore(body.id);
      await queueMemoryForLiveAgents({ reason: 'settings-restore' });
      return {
        changed: result.changed,
        alreadyActive: result.alreadyActive === true,
        id: result.entry?.id ?? '',
        overflowArchived: result.overflowArchived ?? 0,
        overflowIds: result.overflowIds ?? [],
        entryArchived: result.entryArchived === true,
      };
    }));
    register(`${API_PREFIX}/rollback`, guarded(async (body) => {
      const result = await store.rollbackSummary(body.version);
      await queueMemoryForLiveAgents({ reason: 'summary-rollback' });
      return { changed: result.changed, version: result.version, bytes: result.bytes ?? 0, mode: result.mode };
    }));
    register(`${API_PREFIX}/long-term`, guarded(async (body = {}) => {
      const action = String(body.action ?? '');
      if (action === 'update') {
        const result = await store.updateLongTerm({
          text: body.text,
          expectedHash: body.expectedHash,
          protectChanged: body.protectChanged !== false,
          reason: body.reason,
        });
        await queueMemoryForLiveAgents({ reason: 'long-term-edit' });
        return { changed: result.changed, hash: result.hash, bytes: result.bytes, text: result.text };
      }
      if (action === 'unlock') {
        const result = await store.unlockLongTermBlock(body.id, body.reason);
        await queueMemoryForLiveAgents({ reason: 'long-term-unlock' });
        return { changed: result.changed, hash: result.hash, bytes: result.bytes, text: result.text, lockId: result.lockId };
      }
      if (action === 'forget') {
        const result = await store.forgetLongTermBlock({
          id: body.id,
          text: body.text,
          reason: body.reason,
        });
        await queueMemoryForLiveAgents({ reason: 'long-term-forget' });
        return { changed: result.changed, hash: result.hash, bytes: result.bytes, text: result.text, removed: result.removed };
      }
      if (action === 'state') {
        return store.summaryMeta();
      }
      throw new Error('未知的长期记忆操作');
    }));
    register(`${API_PREFIX}/core`, guarded(async (body = {}) => {
      const action = String(body.action ?? 'list');
      const [active, archived, deleted] = await Promise.all([store.listActive(), store.listArchived(), store.listDeleted()]);
      const common = {
        activeIds: active.map((entry) => entry.id),
        archivedIds: archived.filter((entry) => entry.status !== 'deleted').map((entry) => entry.id),
        deletedIds: deleted.map((entry) => entry.id),
        longTermText: await store.readSummary(),
        actor: 'settings',
        reason: 'settings-core',
      };
      if (action === 'list') {
        return { core: { ...core.stats(), maxBytes: config.coreMaxBytes, items: core.list() } };
      }
      if (action === 'add') {
        const sources = String(body.sources ?? '').split(/[,，\s]+/).filter(Boolean);
        const result = await core.add({ title: body.title, body: body.body, sources }, { ...common, reason: 'settings-core-add' });
        await queueMemoryForLiveAgents({ reason: 'core-add' });
        return { changed: result.changed, items: core.list(), stats: core.stats(), id: result.item?.id ?? '' };
      }
      if (action === 'update') {
        const patch = {};
        for (const key of ['title', 'body', 'pinned']) if (body[key] !== undefined) patch[key] = body[key];
        if (body.sources !== undefined) patch.sources = String(body.sources).split(/[,，\s]+/).filter(Boolean);
        if (Object.keys(patch).length === 0) throw new Error('没有需要修改的字段');
        const result = await core.update(String(body.id ?? ''), patch, { ...common, reason: body.reason ?? 'settings-core-update' });
        await queueMemoryForLiveAgents({ reason: 'core-update' });
        return { changed: result.changed, items: core.list(), stats: core.stats() };
      }
      if (action === 'delete') {
        const result = await core.remove(String(body.id ?? ''), body.reason ?? 'settings-delete', common);
        await queueMemoryForLiveAgents({ reason: 'core-delete' });
        return { changed: result.changed, items: core.list(), stats: core.stats() };
      }
      if (action === 'history') {
        return { id: body.id, history: await core.history(String(body.id ?? '')) };
      }
      if (action === 'restore') {
        const result = await core.restoreFromHistory(String(body.id ?? ''), body.seq, common);
        await queueMemoryForLiveAgents({ reason: 'core-restore' });
        return { changed: result.changed, items: core.list(), stats: core.stats() };
      }
      throw new Error('未知的浮动核心操作');
    }));
    register(`${API_PREFIX}/dream`, guarded(async (body = {}) => {
      const action = String(body.action ?? 'status');
      if (action === 'status') {
        return { dreaming: await dreaming.status(), core: { ...core.stats(), items: core.list() } };
      }
      if (action === 'run') {
        const result = await dreaming.runOnce(body.force === true ? 'settings-force' : 'settings', { force: body.force === true });
        if (result.skipped) {
          return { skipped: true, reason: result.errors?.[0] ?? result.reason ?? 'unknown', run: { runId: result.runId, status: result.status } };
        }
        await queueMemoryForLiveAgents({ reason: 'dreaming-run' });
        return {
          run: { runId: result.runId, status: result.status, ops: result.ops, coreAfter: result.coreAfter, errors: result.errors ?? [], snapshotDir: result.snapshotDir ?? '' },
          dreaming: await dreaming.status(),
          core: { ...core.stats(), items: core.list() },
        };
      }
      if (action === 'revert') {
        const result = await dreaming.revertRun(String(body.runId ?? ''), { summary: body.summary === true });
        await queueMemoryForLiveAgents({ reason: 'dream-revert' });
        return { reverted: result.reverted, runId: result.runId, summaryReverted: result.summaryReverted, core: { ...core.stats(), items: core.list() } };
      }
      throw new Error('未知的 Dreaming 操作');
    }));
    register(`${API_PREFIX}/archive`, guarded(async (body = {}) => {
      const action = String(body.action ?? 'list');
      if (action === 'list') {
        const archived = (await store.listArchived()).filter((entry) => entry.status !== 'deleted');
        const query = String(body.query ?? '').trim();
        const limit = Math.max(1, Math.min(50, Number.parseInt(String(body.limit ?? config.archiveRecallLimit), 10) || config.archiveRecallLimit));
        let items = archived;
        if (query) {
          const found = await store.searchArchive(query, { limit });
          const ids = new Set(found.map((entry) => entry.id));
          items = found.length > 0 ? archived.filter((entry) => ids.has(entry.id)) : [];
        }
        return {
          total: archived.length,
          summary: await store.archiveSummary(),
          query,
          items: items.slice(0, limit).map((entry) => ({
            id: entry.id,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt ?? entry.createdAt,
            archivedAt: entry.archivedAt ?? '',
            archiveReason: entry.archiveReason ?? '',
            summary: entry.summary ?? '',
            tags: entry.tags ?? [],
            content: entry.content ?? '',
            importance: entry.importance ?? 1,
          })),
        };
      }
      if (action === 'restore') {
        // 冷库接口只恢复「确实在冷库里」的条目；活动区里的软删除走 /restore。
        const eligibility = await store.restorable(String(body.id ?? ''));
        if (!eligibility.allowed || eligibility.layer !== 'archive') {
          throw new Error(eligibility.reason === 'already-active'
            ? `记忆 ${body.id} 已经在短期记忆里，不需要从冷库恢复`
            : `记忆 ${body.id} 不在冷库里，冷库接口不能恢复它`);
        }
        const result = await store.restore(String(body.id ?? ''));
        await queueMemoryForLiveAgents({ reason: 'archive-restore' });
        return {
          changed: result.changed,
          id: result.entry?.id ?? '',
          overflowArchived: result.overflowArchived ?? 0,
          overflowIds: result.overflowIds ?? [],
          entryArchived: result.entryArchived === true,
        };
      }
      if (action === 'demote') {
        const result = await store.archiveActive(String(body.id ?? ''), body.reason ?? 'settings-demote');
        await queueMemoryForLiveAgents({ reason: 'archive-demote' });
        return { archived: result.archived, id: result.id };
      }
      throw new Error('未知的冷库操作');
    }));
    void writeDiagnostics();
  });

  // 插件在会话中途加载时，为已经存在的本工作区 agent 补一次快照。
  try {
    const agents = ctx.get?.('agents');
    if (agents?.list) {
      for (const agent of agents.list()) {
        if (isRootWorkspaceAgent(agent, config.privateWorkspace)) {
          lastRootAgent = lastRootAgent ?? agent;
          // 启动补同步是后台行为：空会话等到首次请求前由 pre-step 生成当前完整快照。
          void ensureInjected(agent, { background: true }).catch((error) => logWarn(ctx, '已有会话补注入失败', error));
        }
      }
      refreshCurator();
    }
  } catch (error) {
    logWarn(ctx, '枚举已有会话失败', error);
  }

  // Dreaming 自带低频调度（启动延迟 + 30 分钟检查），due 才真正调用模型。
  try {
    dreaming.start();
  } catch (error) {
    logWarn(ctx, 'Dreaming 调度启动失败', error);
  }

  // v2.1：深度记忆启动检查（启动延迟 90 秒，之后由每轮结束的调度继续推进）。
  try {
    scheduleDeepWork(90_000);
  } catch (error) {
    logWarn(ctx, '深度记忆调度启动失败', error);
  }

  diagnostics.coreCount = core.items.length;
  diagnostics.usageTracked = usage.stats().tracked;
  try {
    diagnostics.archiveCount = (await store.listArchived()).length;
  } catch {
    diagnostics.archiveCount = 0;
  }
  // v2.2：检索参数与计数（用于离线核对参数是否真的生效）。
  diagnostics.retrieval = {    enabled: config.retrievalEnabled !== false,
    candidatesMax: config.retrievalCandidatesMax,
    injectMax: config.retrievalInjectMax,
    maxBytes: config.retrievalMaxBytes,
    maxTokens: config.retrievalMaxTokens,
    contextTurns: config.retrievalContextTurns,
    relatedDepth: config.retrievalRelatedDepth,
    tool: 'memory_lookup',
    counters: {
      runs: retrievalLog.counters.runs,
      injected: retrievalLog.counters.injected,
      toolReads: retrievalLog.counters.toolReads,
      citedHits: retrievalLog.counters.citedHits,
    },
  };
  // v2.2.1：渠道隔离摘要（白名单、安全默认值、后台路由是否被暂停）。
  diagnostics.channel = {
    allowlist: MEMORY_PROVIDER_ALLOWLIST,
    safeDefault: { provider: SAFE_MEMORY_ROUTE.provider, model: SAFE_MEMORY_ROUTE.model, reasoningEffort: SAFE_MEMORY_ROUTE.reasoningEffort },
    background: routeState.current,
    backgroundBlocked: routeState.current?.source === 'blocked',
  };
  // 2C-3：辅助检索（默认关闭；独立 providers/日志/熔断，不影响正式后台账号路由）。
  diagnostics.assisted = {
    enabled: config.assistedEnabled === true,
    shadow: config.assistedShadow === true,
    triggerMode: config.assistedTriggerMode,
    provider: assistedRouteState.current,
    providerAllowlist: ASSISTED_PROVIDER_ALLOWLIST,
    model: config.assistedModel,
    reasoningEffort: config.assistedReasoningEffort,
    poolMax: config.assistedPoolMax,
    maxSelect: config.assistedMaxSelect,
    maxOutputTokens: config.assistedMaxOutputTokens,
    timeoutMs: config.assistedTimeoutMs,
    maxConcurrent: config.assistedMaxConcurrent,
    contextEnabled: config.assistedContextEnabled === true,
    contextChars: config.assistedContextChars,
    health: assistedRetrieval.health(),
  };
  // v2.3.0：本地语义检索状态（只含计数与模型信息，不含正文/向量）
  diagnostics.embedding = {
    enabled: config.embeddingEnabled === true,
    ...embeddingClient.diagnostics(),
    index: vectorIndex.status,
    retriever: vectorRetriever.diagnostics(),
    bootstrap: null,
    readiness: {
      readyAt: vectorReadyAt,
      lastDegradedAt: vectorLastDegradedAt,
      lastDegradedReason: vectorLastDegradedReason,
      rebuilding: vectorRebuildActive,
      syncRunning: vectorSyncRunning,
      syncRequested: vectorSyncRequested,
    },
  };
  void vectorBootstrap.then((boot) => {
    if (!boot) return;
    diagnostics.embedding.bootstrap = boot;
    if (boot.failed) {
      vectorLastDegradedAt = new Date().toISOString();
      vectorLastDegradedReason = String(boot.failed).slice(0, 120);
    }
    void writeDiagnostics();
  }).catch(() => {});
  diagnostics.applyCompleted = true;
  diagnostics.status = 'ok';
  await writeDiagnostics();
}

export { isWorkspacePath, byteLength };
