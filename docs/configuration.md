# 配置参考

完整配置在仓库根目录 `cordis.patch.yml`（bundle 默认）和 `install/config.template.yml`（安装器写入 profile 的模板）。两份文件都包含 158 个配置键，值来自生产 `2.4.0-2c4.0` 的实际生效配置；模板只把三个路径替换为占位符。

带 **⚡** 的键是 `volatile`，可在设置页「记忆设置」中热改；其他键修改后需重启 DSH。机器可读的默认值/键清单见根目录 `MANIFEST.json`。

## 1. 必填路径

| 字段 | 说明 |
|---|---|
| `privateWorkspace` | 绝对路径；工具与注入只在该目录（含子目录）内生效 |
| `memoryDir` | 绝对路径；短期/长期/冷库/回忆录/向量索引的落盘目录 |
| `globalMemoryDir` | 绝对路径或 `''`；空字符串表示不使用全局摘要 |

安装器使用 `<WORKSPACE>\.dsh\memories-feiyu` 与 `<WORKSPACE>\.dsh\memories-feiyu\global`。如果自定义到其他位置，必须显式修改配置。

## 2. 向量与运行时路径

以下三项默认自动解析，不需要写在配置里；也可以在 profile 中显式覆盖：

| 字段 | 自动默认 |
|---|---|
| `embeddingPython` | `<PLUGIN_ROOT>\runtime\embedding\python\python.exe` |
| `embeddingWorker` | `<PLUGIN_ROOT>\runtime\embedding\worker\embed_worker.py` |
| `embeddingModelDir` | `<PLUGIN_ROOT>\models\embedding\bge-m3-onnx-int8` |

也可以用环境变量覆盖：`DSH_MEMORY_EMBEDDING_PYTHON`、`DSH_MEMORY_EMBEDDING_WORKER`、`DSH_MEMORY_EMBEDDING_MODEL_DIR`。embedding client 会把解析后的模型目录通过 `FEIYU_EMBED_MODEL_DIR` 传给 worker。

## 3. 注入预算

生产配置中下列注入上限为 `0`（不限）：

| 字段 | 生产值 | 说明 |
|---|---:|---|
| `scopeMaxBytes` ⚡ | 0 | 工作区长期摘要注入字节上限；0 = 不限 |
| `scopeMaxTokens` ⚡ | 0 | 同上，token 计 |
| `maxBytes` ⚡ | 0 | 摘要总预算；0 = 不限 |
| `globalMaxBytes` | 0 | 全局摘要预算；0 = 不限 |
| `indexMaxBytes` ⚡ | 0 | 短期索引注入字节上限；0 = 不限 |
| `indexMaxTokens` ⚡ | 0 | 同上，token 计 |
| `injectIndex` ⚡ | true | 是否注入短期索引 |
| `contextBudgetRatio` | 0 | 模型上下文比例预算；0 = 不按窗口比例封顶 |
| `contextBudgetHardRatio` | 0 | 硬比例上限；生产为 0 |
| `fallbackContextTokens` | 8192 | 启用比例预算但读不到窗口时的回退值 |
| `autoSummary` ⚡ | true | 允许自动演化长期记忆 |
| `maxSnapshotsPerSession` ⚡ | 8 | 兼容保留字段，不再作为累计次数上限 |
| `digestMaxBytes` / `digestMaxTokens` | 12000 / 4000 | 单条增量注入容量保护 |

`0` 的“不限”语义只适用于上述注入预算字段；其他正整数字段为 0 会在启动校验时报错。

## 4. 容量与版本

| 字段 | 生产值 | 说明 |
|---|---:|---|
| `maxActiveMemories` ⚡ | 500 | 活跃短期记忆条数上限 |
| `rawArchiveMaxBytes` | 900000 | 短期记忆文件容量上限 |
| `keepSummaryVersions` ⚡ | 30 | 长期版本保留数 |
| `fullSyncChangedEntries` | 12 | 兼容保留字段；当前同步按增量表达能力决定是否回退完整快照，不再按条数阈值强制整份快照 |
| `fullSyncOnDelete` | true | 兼容保留字段；普通删除走增量失效通知，仅当增量无法表达时回退完整快照 |

## 5. Curator 与长期综合

| 字段 | 生产值 | 说明 |
|---|---:|---|
| `curatorEnabled` | true | 自动整理总开关 |
| `curatorThresholdTurns` | 20 | 工作区未整理完整回合阈值 |
| `curatorSessionsPerBatch` | 8 | 每批会话 |
| `curatorBatchesPerRun` | 8 | 每次最多批数 |
| `curatorTurnsPerSlice` | 8 | 每片回合 |
| `curatorMaxBytes` / `curatorMaxTokens` | 64000 / 12000 | 单次输入预算 |
| `curatorBatchBytes` / `curatorBatchTokens` | 32000 / 6000 | 单批预算 |
| `curatorMaxOutputTokens` | 4000 | 阶段 1 输出预算 |
| `curatorTimeoutMs` | 120000 | 调用超时 |
| `curatorEntriesShown` | 80 | 展示的现有条目数 |
| `curatorRunsPerHour` | 3 | 每小时上限 |
| `curatorStartupDelayMs` / `curatorCooldownMs` | 60000 / 60000 | 启动延迟 / 冷却 |
| `curatorDurabilityGate` | true | 耐久性闸门 |
| `curatorBackfill` | false | 首次启用不回填历史 |
| `longTermMode` | apply | `off` / `preview` / `apply` |
| `longTermSynthesisMaxBytes` / `MaxTokens` | 64000 / 16000 | 阶段 2 输入预算（保留兼容字段） |
| `longTermMaxOutputTokens` | 4000 | 阶段 2 输出预算 |
| `consolidateMaxBytes` / `consolidateMaxTokens` | 36000 / 8192 | 长期摘要综合输入 |
| `curateMaxBytes` / `curateMaxTokens` | 64000 / 2000 | 策展材料预算 |

实际长期合成按当前摘要、新增材料和模型上下文动态规划，不把固定字节/token 当作唯一截断依据；删除保护、锁定块和版本保护始终生效。

## 6. 有效命中与浮动核心

| 字段 | 生产值 | 说明 |
|---|---:|---|
| `hitStatsMode` ⚡ | observe | 只统计，不参与自动淘汰 |
| `usageHalfLifeDays` ⚡ | 30 | 活跃度半衰期 |
| `usageDailyHitCap` ⚡ | 5 | 单条每天最多命中计数 |
| `activityGraceHours` ⚡ | 24 | 保护窗口 |
| `usageCompactAfterLines` | 2000 | usage WAL 折叠阈值 |
| `coreEnabled` ⚡ | true | 浮动核心开关 |
| `coreMaxItems` ⚡ | 10 | 条数上限 |
| `coreItemMaxBytes` ⚡ | 600 | 单条字节上限 |
| `coreMaxBytes` ⚡ | 0 | 核心注入预算；0 = 不限 |
| `coreMinSources` ⚡ | 2 | 每条最少来源 |
| `coreOverlapThreshold` | 0.6 | 与长期记忆重合阈值 |

## 7. Dreaming 与 Deep

| 字段 | 生产值 | 说明 |
|---|---:|---|
| `dreamingEnabled` ⚡ | true | Dreaming 开关 |
| `dreamingIntervalHours` | 24 | 间隔触发 |
| `dreamingMinNewMemories` | 6 | 新增条数触发 |
| `dreamingHeatThreshold` | 3 | 热度变化触发 |
| `dreamingRunsPerDay` | 2 | 每天上限 |
| `dreamingMaxBytes` / `MaxTokens` | 48000 / 12000 | 输入预算 |
| `dreamingMaxOutputTokens` ⚡ | 6000 | 初始输出预算 |
| `dreamingMaxOutputTokensCap` ⚡ | 16000 | 自适应输出上限 |
| `dreamingTimeoutMs` | 180000 | 超时 |
| `dreamingCooldownMs` / `StartupDelayMs` | 300000 / 90000 | 冷却 / 启动延迟 |
| `dreamingCandidates` | 60 | 候选条数 |
| `deepEnabled` ⚡ | true | 深度记忆开关 |
| `deepIncrementalEnabled` ⚡ | true | 增量提取开关 |
| `deepMinPendingTurns` | 3 | 增量触发阈值 |
| `deepTurnsPerCall` | 6 | 每次回合数 |
| `deepMaxBytes` / `MaxTokens` | 48000 / 12000 | 输入预算 |
| `deepMaxContentBytes` | 12000 | 单条正文上限 |
| `deepMaxOutputTokens` / `Cap` | 4000 / 12000 | 输出预算与上限 |
| `deepRunsPerHour` | 2 | 每小时上限 |
| `deepConsolidationEnabled` ⚡ | true | 周期整合开关 |
| `deepConsolidationIntervalHours` | 72 | 周期整合间隔 |
| `deepConsolidationMinEntries` | 12 | 周期整合新增阈值 |
| `deepConsolidationRunsPerDay` | 2 | 周期整合每天上限 |
| `deepTransientTtlHours` | 720 | 近期状态默认时效 |
| `deepMemoirEnabled` ⚡ | true | 深度回忆录补全 |
| `memoirEnabled` ⚡ | true | 共同回忆录 |
| `memoirMaxItems` / `memoirItemMaxBytes` | 400 / 2400 | 回忆录容量 |
| `archiveRecallLimit` ⚡ | 20 | 冷库默认回忆条数 |

## 8. 检索、向量与模型辅助

| 字段 | 生产值 | 说明 |
|---|---:|---|
| `retrievalEnabled` ⚡ | true | 相关性召回 |
| `retrievalMaxBytes` / `MaxTokens` ⚡ | 24000 / 6000 | 召回注入预算 |
| `retrievalTopK` ⚡ | 6 | Top K |
| `retrievalMinScore` ⚡ | 2 | 最低命中分 |
| `retrievalMaxQueryChars` | 2400 | 查询最大字符 |
| `retrievalCandidatesMax` ⚡ | 30 | 候选上限 |
| `retrievalInjectMax` ⚡ | 12 | 最终注入上限 |
| `retrievalContextTurns` ⚡ | 6 | 上下文轮数 |
| `retrievalRelatedDepth` ⚡ | 2 | 关联链深度 |
| `retrievalHistoryBoost` ⚡ | 1.6 | 历史意图倍率 |
| `retrievalMaxPerTurn` ⚡ | 2 | 单轮最多检索次数 |
| `retrievalLogEnabled` ⚡ | true | 元数据日志 |
| `retrievalLogMaxLines` ⚡ | 2000 | 日志轮转行数 |
| `embeddingEnabled` ⚡ | true | 本地向量开关 |
| `embeddingKeepAlive` ⚡ | false | 空闲释放（true = 常驻） |
| `embeddingThreads` ⚡ | 4 | CPU 线程 |
| `embeddingIdleSeconds` ⚡ | 900 | 空闲释放秒数 |
| `embeddingColdTimeoutMs` / `WarmTimeoutMs` ⚡ | 30000 / 8000 | 冷/热超时 |
| `embeddingQueueMax` ⚡ | 8 | 队列上限 |
| `embeddingMaxFailures` ⚡ | 3 | 熔断前失败数 |
| `embeddingBreakerMs` ⚡ | 600000 | 熔断冷却 |
| `embeddingBatchSize` ⚡ | 16 | 批量大小 |
| `embeddingMinSim` ⚡ | 0.3 | 最低相似度 |
| `embeddingTopK` ⚡ | 30 | 向量候选数 |
| `embeddingVectorOnlyMin` ⚡ | 0.62 | 仅向量命中阈值 |
| `embeddingDim` | 1024 | 向量维度 |
| `embeddingModelTag` / `Version` | bge-m3-onnx-int8 / v1 | 索引模型标识 |
| `forgetSimilarityThreshold` | 0.55 | 已删除内容近似阈值 |
| `assistedEnabled` ⚡ | false | 模型辅助检索正式开关（生产关闭） |
| `assistedShadow` ⚡ | true | 影子诊断（不改变正式注入） |
| `assistedTriggerMode` ⚡ | always | 生产影子触发方式 |
| `assistedProvider` ⚡ | deepseek-account | 辅助通道（影子不切换正式渠道） |
| `assistedModel` ⚡ | deepseek-flash | 辅助模型 |
| `assistedReasoningEffort` ⚡ | off | 辅助推理强度 |
| `assistedPoolMax` / `MaxSelect` ⚡ | 12 / 12 | 候选池与选择上限 |
| `assistedMaxOutputTokens` / `TimeoutMs` ⚡ | 1024 / 5000 | 输出与超时 |
| `assistedMaxConcurrent` ⚡ | 1 | 并发 |
| `assistedBreakerThreshold` / `CooldownMs` ⚡ | 3 / 300000 | 熔断配置 |
| `assistedContextEnabled` / `ContextChars` ⚡ | true / 400 | 辅助上下文 |
| `historyRebuildDir` ⚡ | `''` | 历史重建状态目录；不配置则不展示 |

## 9. 后台模型渠道（不可省略）

| 字段 | 生产值 | 说明 |
|---|---|---|
| `memoryModelProvider` ⚡ | deepseek-account | 后台记忆任务白名单渠道 |
| `memoryModel` ⚡ | deepseek-flash | 后台模型 |
| `memoryReasoningEffort` ⚡ | low | 后台推理强度 |

不得把这些字段切换到非白名单渠道；当前代码只允许 `deepseek-account`，否则后台任务安全暂停。

## 10. 校验规则

```text
privateWorkspace / memoryDir / globalMemoryDir（非空时）必须是绝对路径
maxBytes / scope / index / core 等整型字段按 0=不限语义校验
contextBudgetRatio ∈ [0, 0.08]
contextBudgetHardRatio ∈ [0, 0.10]
同时启用时 hardRatio ≥ ratio
hitStatsMode ∈ {observe, enforce}
longTermMode ∈ {off, preview, apply}
assistedTriggerMode ∈ {off, heuristic, always}
memoryReasoningEffort / deepReasoningEffort / dreamingReasoningEffort ∈ {off, low, medium, high}
assistedReasoningEffort ∈ {off, low, high, max}
deepMaxOutputTokensCap ≥ deepMaxOutputTokens
dreamingMaxOutputTokensCap ≥ dreamingMaxOutputTokens
```

## 11. 修改配置

- **安装时**：`install/install.ps1 -Workspace <绝对路径>` 自动替换占位符，写入完整配置；
- **安装后**：在 profile 的 `cordis.patch.yml` 修改 `- id: dsh-memory-feiyu` 条目，然后重启 DSH；
- **热改**：设置页「记忆设置」只修改 volatile 键；
- **不要**手工复制生产 `cordis.patch.yml` 到公开包；其中包含机器路径和私人工作区名；
- 修改后可用 `node install/configure-profile.mjs` 重新生成，但会以模板值覆盖该条目，先备份原条目。

本版本不包含任何真实凭据；模型认证使用 DSH 的账号机制，不写入本插件配置。
