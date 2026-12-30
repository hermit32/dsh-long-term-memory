/**
 * dsh-memory-feiyu 的浏览器设置页。
 * 在 Settings 的 settings.section 槽位注册“记忆”页：
 * - 读取记忆库状态（活动/归档/摘要/版本/索引预览/最近事件）
 * - 编辑真实生效的 volatile 配置（索引注入、自动摘要、预算、上限）
 */
window.__ModuleLoader__.load({
  id: 'dsh-memory-feiyu',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const NS = 'settings.memory';
    const NAMESPACE = 'dsh-memory-feiyu';
    // 相对路径按「当前会话 cwd」解析；设置页可能选中其他工作区的会话，因此优先用绝对路径。
    const MEMORY_DIR = '.dsh/memories-feiyu';
    // 绝对路径由 Host 状态返回；Host 不可用时退回工作区相对目录，不在前端写死机器路径。
    const MEMORY_ABS_DIR = '';

    const zh = {
      nav: '记忆',
      title: '记忆',
      description: '只对当前配置的私有工作区生效。短期记忆逐条保存事实，长期记忆由 AI 持续综合、去重和更新。',
      workspaceOnly: '记忆库只在该私有工作区的根会话中可读写；当前会话不属于该工作区，已隐藏内容并禁用操作。',
      loading: '正在读取设置…',
      unavailable: '记忆插件当前未加载。',
      readOnly: '当前部署的设置是只读的。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      saveFailed: '保存失败，请检查数值后重试。',
      reset: '恢复默认',
      noChanges: '没有改动需要保存。',
      noChange: '内容没有变化，未写入。',
      invalidNumber: '请输入不小于 {min} 的整数。',
      maxTooSmall: '摘要总预算必须至少比工作区摘要预算多 2000 B。',
      statusTitle: '记忆库状态',
      refresh: '刷新',
      refreshing: '读取中…',
      active: '短期记忆（有效）',
      archived: '短期记忆（已归档）',
      summary: '长期记忆大小',
      versions: '长期记忆版本',
      summaryModeLabel: '长期记忆更新方式',
      modeAuto: '自动演化',
      modeManual: '已冻结',
      switchAuto: '恢复自动演化',
      curatorLabel: '记忆整理',
      curatorPending: '待整理 {turns} 轮 / 根会话 {sessions} 个',
      parseErrors: '损坏记录 {count} 条（已隔离，写操作暂停）',
      indexPreview: '短期记忆索引预览',
      recent: '最近事件',
      noSession: '打开一个会话后可以读取记忆库状态。',
      noEntries: '（暂无短期记忆）',
      noSummary: '（暂无长期记忆）',
      noEvents: '（暂无事件）',
      entriesTitle: '短期记忆',
      activeList: '短期记忆（有效）',
      deletedList: '短期记忆（已删除，可恢复）',
      noDeleted: '（没有被删除的记忆）',
      deleteBtn: '删除',
      confirmDelete: '确认删除',
      restoreBtn: '恢复',
      cancelBtn: '取消',
      versionsTitle: '长期记忆版本历史',
      noVersions: '（还没有历史版本）',
      rollbackBtn: '回滚',
      confirmRollback: '确认回滚',
      softDeleteHint: '短期记忆删除是软删除：正文保留，随时可恢复；删除后仅由它支持的长期事实会从注入中移除。',
      readEmptyHint: '读不到记忆文件：设置页没能读取当前配置记忆目录的内容（可能是当前会话的工作区不对，或文件服务受限）。记忆本身仍然正常工作。',
      hostReadOnly: 'Host 认证不可用，当前只读；请修复/重启 DSH 认证后再编辑。',
      longTermTitle: '长期记忆',
      longTermHint: 'AI 综合出的用户认知。编辑后改动段落会自动锁定，AI 不能覆盖；可逐条解锁，让未来继续演化。',
      longTermEdit: '编辑长期记忆',
      longTermSave: '保存并保护修改',
      longTermCancel: '取消',
      longTermUnlock: '解锁',
      longTermDelete: '删除',
      longTermConfirmDelete: '确认删除',
      longTermEmpty: '暂无长期记忆。',
      longTermLocked: '已锁定',
      longTermSaved: '长期记忆已更新',
      longTermDeleted: '已删除长期记忆片段',
      longTermIndexError: '长期版本索引与文件不一致；编辑/回滚已暂停，请先运行 repair-summary-index。',
      longTermForgotten: '已遗忘 {count} 条长期内容',
      traceLabel: '溯源',
      editBtn: '编辑',
      historyBtn: '历史',
      saveBtn: '保存修改',
      contentLabel: '正文',
      summaryLabel: '概述',
      tagsLabel: '标签（逗号分隔）',
      quoteLabel: '引文（可选）',
      reasonLabel: '修改原因（可选）',
      editOk: '已更新 {id}',
      historyTitle: '修改历史',
      noHistory: '（没有修改历史）',
      revertBtn: '回退',
      revertOk: '已回退到第 {version} 次修改前',
      deleteReason: '删除原因',
      actionBusy: '处理中…',
      deleteOk: '已删除 {id}',
      restoreOk: '已恢复 {id}',
      rollbackOk: '已回滚到版本 {version}',
      actionFailed: '操作失败：{error}',
      bytes: 'B',
      statusError: '读取记忆库失败：{error}',
      filesUnavailable: '文件读取服务不可用，暂时只能修改设置。',
      indexInject: '注入记忆索引',
      indexInjectHint: '新会话第一轮注入活动记忆索引；关闭后只注入摘要。',
      autoSummary: '自动演化长期记忆',
      autoSummaryHint: '允许 Curator 在有新短期记忆时综合长期记忆；冻结后只保留当前版本。',
      scopeMaxBytes: '工作区摘要预算（B）',
      scopeMaxBytesHint: '私有工作区摘要最多占用多少字节；0 = 不限。',
      maxBytes: '摘要总预算（B）',
      maxBytesHint: '全局摘要 + 工作区摘要的总上限。',
      maxActiveMemories: '活动记忆上限',
      maxActiveMemoriesHint: '超过后最旧记忆进入 archive，不会被删除。',
      keepSummaryVersions: '保留摘要版本',
      keepSummaryVersionsHint: 'summary_history 中最多保留多少份旧摘要。',
      indexMaxBytes: '索引字节上限',
      indexMaxBytesHint: '活动记忆索引最多占用多少字节；0 = 不限。',
      indexMaxTokens: '索引 token 上限',
      indexMaxTokensHint: '活动记忆索引最多占用多少 token；0 = 不限。',
      configTitle: '记忆设置',
      configHint: '这些改动会写入当前 profile，并即时影响记忆行为。',
      pathNote: '记忆文件位于配置项 memoryDir（默认是工作区的 .dsh/memories-feiyu）；修改会保存到当前 DSH profile。',
      statusNote: '状态读取为只读，不会修改记忆文件。',

      /* ---------- v2.0 ---------- */
      overviewTitle: '记忆总览',
      overviewHint: '短期、冷库、长期、浮动核心与 Dreaming 的真实状态（全部来自后端）。',
      layerShort: '短期活跃',
      layerArchive: '冷库',
      layerLong: '长期记忆',
      layerCore: '浮动核心',
      layerHits: '今日有效命中',
      activeLimit: '上限 {max} 条',
      coreLimit: '上限 {max} 条',
      bytesSuffix: 'B',
      never: '尚未运行',
      dreamLastRun: '上次 Dreaming',
      startsAt: '开始 {time}',
      coreTitle: '浮动核心记忆',
      coreHint: 'Dreaming 从短期记忆里综合出的当前重点，最多 {max} 条。与长期记忆重复的不会注入；固定的条目不会被自动改写或删除。它是一层综合视图，不会合并或改写短期记忆正文。',
      coreEmpty: '（暂无浮动核心记忆；有新的短期记忆后 Dreaming 会自动综合）',
      coreAddBtn: '新增核心记忆',
      coreNewTitle: '新的核心记忆',
      coreEditTitle: '编辑核心记忆',
      coreSave: '保存',
      corePin: '固定',
      coreUnpin: '取消固定',
      corePinned: '已固定',
      coreHistoryBtn: '历史',
      coreDelete: '删除',
      coreConfirmDelete: '确认删除',
      coreSources: '来源',
      coreSourcesLabel: '来源短期记忆 ID（逗号分隔，至少 2 条）',
      coreTitleLabel: '标题（≤30 字）',
      coreBodyLabel: '正文（≤400 字）',
      coreHistoryEmpty: '（没有变更历史）',
      coreRestoreBtn: '回退',
      coreSaved: '浮动核心已更新',
      coreDeleted: '已删除浮动核心 {id}',
      coreHistoryTitle: '变更历史',
      coreBudget: '{bytes} B / {max} B',
      corePinnedNote: '固定条目自动流程不能改',
      coreSourceCount: '{count} 条来源',
      sortLabel: '排序',
      sortActivity: '按活跃度',
      sortTime: '按时间',
      activityLabel: '活跃度 {score} · 命中 {hits} · {ago}',
      today: '今天',
      yesterday: '昨天',
      daysAgo: '{days} 天前',
      archiveTitle: '冷库 Archive',
      archiveHint: '冷库不参与日常注入、默认搜索和自动整理。只有你明确要求回忆过去时才会被检索；回忆不等于恢复，这里不会被自动搬回。',
      archiveSearchPlaceholder: '搜索冷库（关键词、主题、人物）',
      archiveSearchBtn: '搜索',
      archiveClear: '清空',
      archiveSearchEmpty: '（没有匹配的冷库条目）',
      archiveEmpty: '（冷库是空的）',
      archiveRestoreBtn: '恢复',
      archiveDemoteBtn: '移入冷库',
      archiveRestored: '已恢复 {id}',
      archiveDemoted: '已移入冷库 {id}',
      archiveTotal: '共 {count} 条 · {bytes} B',
      archiveNoHost: '冷库详情需要 Host 接口；当前只能读取文件层。',
      dreamTitle: 'Dreaming 深度整合',
      dreamHint: '比 Curator 更低频：整合重复/相关/高频的短期记忆、维护浮动核心、提炼长期认知。到点自动运行，也可以手动触发。',
      dreamRun: '立即运行',
      dreamForce: '忽略间隔与阈值',
      dreamDue: '到期',
      dreamIdle: '未到期',
      dreamRuns: '运行记录',
      dreamNoRuns: '（还没有运行记录）',
      dreamOps: '+{add} / ~{update} / -{remove}',
      dreamRevert: '回滚',
      dreamConfirmRevert: '确认回滚',
      dreamRunOk: 'Dreaming 完成：{status}',
      dreamRunSkipped: 'Dreaming 未执行：{reason}',
      dreamRevertOk: '已回滚 {runId}',
      dreamStatusLine: '状态：{status} · 浮动核心 {core} 条',
      dreamReasonLabel: '触发原因',
      dreamDuration: '耗时',
      dreamErrors: '错误',
      dreamingEnabled: '启用 Dreaming',
      dreamingEnabledHint: '关闭后不再自动整合，也不维护浮动核心（手动运行仍可用）。',
      dreamingIntervalHours: 'Dreaming 间隔（小时）',
      dreamingIntervalHoursHint: '没有新记忆时，至少间隔这么久才做一次深度整合。',
      dreamingMinNewMemories: '新记忆触发条数',
      dreamingMinNewMemoriesHint: '新增/变更的短期记忆达到这个数量就触发一次。',
      dreamingHeatThreshold: '热度变化触发条数',
      dreamingHeatThresholdHint: '有效命中（次数/最后命中时间）变化达到这么多条时，Dreaming 也会跑一次，不再只等正文变化。',
      dreamingRunsPerDay: '每天最多运行次数',
      dreamingRunsPerDayHint: '防止 Dreaming 过于频繁地占用模型。',
      coreMaxItems: '浮动核心上限',
      coreMaxItemsHint: '最多保留多少条浮动核心记忆（1～10）。',
      coreMaxBytes: '浮动核心注入预算（B）',
      coreMaxBytesHint: '浮动核心在快照里最多占多少字节；0 = 不限。',
      coreItemMaxBytes: '单条核心记忆上限（B）',
      coreItemMaxBytesHint: '单条浮动核心正文的字节上限。',
      usageHalfLifeDays: '活跃度半衰期（天）',
      usageHalfLifeDaysHint: '最后一次有效引用/实质更新的权重衰减速度。',
      hitStatsMode: '命中统计用途',
      hitStatsModeHint: '观察模式只统计和展示，不参与自动归档；确认转述漏计/ID 误计可接受后再切到参与归档。',
      hitModeObserve: '观察（不参与归档）',
      hitModeEnforce: '参与归档',
      hitObserveNote: '命中统计：观察中——只记录和展示，不参与自动归档。',
      hitReasons: '命中来源：助手引用 {assistant} · 用户再次提及 {user} · 两者都提到 {both}',
      archiveOverflowNote: '（容量上限：{count} 条低活跃记忆已移入冷库）',
      hitEnforceNote: '命中统计：参与归档——活跃度会按命中次数影响淘汰顺序。',
      usageDailyHitCap: '单条每日命中上限',
      usageDailyHitCapHint: '同一条记忆每天最多计多少次有效命中，防止自我强化。',
      activityGraceHours: '活跃保护窗口（小时）',
      activityGraceHoursHint: '窗口内被引用/更新的记忆不会被容量淘汰搬进冷库（严重超容时除外）。',
      archiveRecallLimit: '回忆检索条数',
      archiveRecallLimitHint: 'memory_recall 默认返回多少条冷库记忆。',
      invalidNumberRange: '请输入 {min}～{max} 之间的数值。',
      groupOverview: '记忆总览',
      groupOverviewHint: '当前记忆规模、运行模式与长期记忆概况。',
      groupManagement: '记忆管理',
      groupManagementHint: '管理短期记忆、长期记忆、浮动核心与冷库。',
      groupRetrieval: '智能检索',
      groupRetrievalHint: '调整相关召回、本地语义索引与 2C 辅助检索。',
      groupEmbedding: '本地语义索引 / Embedding',
      groupAssisted: '2C 辅助检索',
      detailsTitle: '详细状态（索引预览与最近事件）',
      groupOrganize: '自动整理',
      groupOrganizeHint: 'Curator、Dreaming、深度记忆和共同回忆录的配置与状态。',
      groupHistory: '历史重建',
      groupHistoryHint: '查看历史会话覆盖、待处理进度和独立重建任务状态；不改变生产记忆。',
      groupDiagnostics: '运行诊断',
      groupDiagnosticsHint: '只读查看插件版本、渠道、检索漏斗、Worker 与辅助检索状态。',
      groupAdvanced: '高级设置',
      groupAdvancedHint: '低频率参数与只读兼容字段；非 volatile 项需要修改 profile 并重启。',
      triggerOff: '关闭（off）', triggerHeuristic: '启发式（heuristic）', triggerAlways: '每回合（always）',
      providerAccount: 'DeepSeek 官方账号', providerOfficial: 'DeepSeek 官方 API',
      modelFlash: 'deepseek-flash', effortOff: 'off（关闭思考）', effortLow: 'low（低）', effortMedium: 'medium（中）', effortHigh: 'high（高）', effortMax: 'max（最高）',
      safeDefault: '使用安全默认',
      retrievalStatusTitle: '智能检索运行状态', retrievalStatusHint: '来自后端实时健康信息；设置保存后立即生效。',
      autoStatusTitle: '自动整理状态', autoStatusHint: 'Curator、Dreaming、深度记忆与回忆录的真实运行状态。',
      historyTitle: '历史会话与重建', historyHint: '只读统计；重建结果位于独立目录，不写生产记忆。',
      diagnosticsTitle: '运行诊断', diagnosticsHint: '只读诊断信息，不含记忆正文或密钥。',
      advancedTitle: '高级设置', advancedHint: '这里放置不常用或旧版兼容字段；修改后保存。',
      legacyTitle: '旧版兼容字段（只读）', legacyHint: '这些值保留用于兼容旧配置，当前主流程不把它们当作硬限制。',
      readonlyTitle: '其他只读/需重启配置',
      packageVersionLabel: '插件版本', statusLabel: '状态', llmCallsLabel: 'LLM 调用', llmFailedLabel: 'LLM 失败',
      retrievalQueriesLabel: '召回查询', retrievalInjectedLabel: '自动注入', sourceHashLabel: '源码哈希', routeLabel: '当前路由',
      channelLabel: '渠道隔离', retrievalFunnelLabel: '检索漏斗', retrievalCountersLabel: '检索计数', embeddingWorkerLabel: 'Embedding Worker', errorsLabel: '错误',
      notConfiguredLabel: '未配置', notAvailableLabel: '状态文件不可用', enabledLabel: '已启用', disabledLabel: '已关闭', readyLabel: '就绪',
      yesLabel: '是', noLabel: '否', openLabel: '已打开', closedLabel: '正常',
      assistedCalls: '辅助调用次数', assistedFallback: '辅助本地回退', circuitBreaker: '辅助熔断', assistedStats: '辅助统计',
      embeddingStatusTitle: '语义索引与 Worker', curatorPendingLabel: 'Curator 待处理', baselineSkippedLabel: '基线跳过会话',
      deepPendingLabel: '深度待处理回合', deepTasksLabel: '深度未完成任务', memoirTotalLabel: '回忆录条数', taxonomyCoveredLabel: '分类覆盖',
      curatorLastRunLabel: 'Curator 上次运行', deepLastRunLabel: '深度记忆上次运行', memoirDetailLabel: '回忆录详情',
      historyRootSessions: '根会话数', rebuildDirLabel: '重建状态目录', rebuildStageLabel: '重建进度', rebuildCoverageLabel: '覆盖率',
      rebuildUsageLabel: '重建 Token 用量', rebuildErrorLabel: '重建错误',
      scopeMaxTokens: '长期输入 Token 上限', scopeMaxTokensHint: '0 = 不限；用于长期摘要合成的输入预算。',
      maxSnapshotsPerSession: '每会话快照保留数（旧版兼容）', maxSnapshotsPerSessionHint: '旧版字段；当前完整快照不再按此数量硬限制。',
      retrievalEnabled: '启用自动相关召回', retrievalEnabledHint: '关闭后不进行每轮自动相关记忆召回。',
      retrievalMaxBytes: '召回注入字节上限', retrievalMaxBytesHint: '自动召回消息的最大字节数；0 = 不限。',
      retrievalMaxTokens: '召回注入 Token 上限', retrievalMaxTokensHint: '自动召回消息的 Token 预算；0 = 不限。',
      retrievalTopK: '关键词检索条数', retrievalTopKHint: '本地关键词检索最多返回多少条。',
      retrievalMinScore: '本地相关度门槛', retrievalMinScoreHint: '关键词命中分数低于此值不进入候选。',
      retrievalCandidatesMax: '候选评估上限', retrievalCandidatesMaxHint: '统一检索最多评估多少条候选。',
      retrievalInjectMax: '自动召回条数上限', retrievalInjectMaxHint: '每轮最多注入多少条相关记忆。',
      retrievalContextTurns: '召回上下文轮数', retrievalContextTurnsHint: '构造查询时参考最近多少轮对话。',
      retrievalRelatedDepth: '关联记忆追溯深度', retrievalRelatedDepthHint: '沿关联链最多追溯几层；0 = 不追溯。',
      retrievalHistoryBoost: '历史意图加权', retrievalHistoryBoostHint: '明确回忆过去时，提高冷库/历史记忆权重。',
      retrievalMaxPerTurn: '每回合最多召回次数', retrievalMaxPerTurnHint: '单个用户回合最多执行多少次自动检索。',
      retrievalLogEnabled: '记录检索日志', retrievalLogEnabledHint: '只记录匿名检索元数据，不记录正文。',
      retrievalLogMaxLines: '检索日志保留行数', retrievalLogMaxLinesHint: '超过后轮转，保留最近一半。',
      assistedEnabled: '启用 2C 辅助检索', assistedEnabledHint: '总开关；关闭时保持原有本地召回行为。',
      assistedShadow: '影子模式', assistedShadowHint: '只记录筛选差异与匿名诊断，不改变实际注入。',
      assistedTriggerMode: '辅助检索触发策略', assistedTriggerModeHint: 'off=关闭；heuristic=按本地信号触发；always=候选非空时每回合调用。',
      assistedProvider: '辅助检索渠道', assistedProviderHint: '仅允许 DeepSeek 账号或官方 API；不会自动回退第三方。',
      assistedModel: '辅助检索模型', assistedModelHint: '当前仅允许 deepseek-flash。',
      assistedReasoningEffort: '辅助推理强度', assistedReasoningEffortHint: 'off 最快；当前实验推荐 off。',
      assistedPoolMax: '辅助候选池条数', assistedPoolMaxHint: '送入辅助筛选器的最大候选数量。',
      assistedMaxSelect: '辅助最多选择条数', assistedMaxSelectHint: '模型单次最多选择多少条候选。',
      assistedMaxOutputTokens: '辅助最大输出 Token', assistedMaxOutputTokensHint: '辅助筛选模型输出上限；过小可能导致 thinking 截断。',
      assistedTimeoutMs: '辅助检索超时（毫秒）', assistedTimeoutMsHint: '超时后按安全回退处理，不阻塞主聊天。',
      assistedMaxConcurrent: '辅助并发上限', assistedMaxConcurrentHint: '同时进行的辅助模型请求数；默认 1。',
      assistedBreakerThreshold: '辅助熔断阈值', assistedBreakerThresholdHint: '连续失败多少次后打开熔断。',
      assistedBreakerCooldownMs: '辅助熔断冷却（毫秒）', assistedBreakerCooldownMsHint: '熔断后多久允许尝试恢复。',
      assistedContextEnabled: '启用上下文辅助查询', assistedContextEnabledHint: '向量召回时使用最近有限上下文帮助理解省略句。',
      assistedContextChars: '上下文辅助查询字符数', assistedContextCharsHint: '最多拼接最近多少字符上下文。',
      historyRebuildDir: '历史重建状态目录', historyRebuildDirHint: '独立全量重建目录，用于只读显示进度；不会写入生产记忆目录。',
      embeddingEnabled: '启用本地语义检索', embeddingEnabledHint: '启用 BGE-M3 本地向量索引；关闭时退回关键词/统一检索。',
      embeddingKeepAlive: '保持 embedding Worker', embeddingKeepAliveHint: '关闭后空闲一段时间释放 Worker。',
      embeddingThreads: 'embedding 线程数', embeddingThreadsHint: '本地 ONNX Worker 使用的线程数。',
      embeddingIdleSeconds: 'Worker 空闲释放秒数', embeddingIdleSecondsHint: '空闲多久后释放 embedding Worker。',
      embeddingColdTimeoutMs: '冷启动超时（毫秒）', embeddingColdTimeoutMsHint: '首次启动 Worker/加载模型的超时。',
      embeddingWarmTimeoutMs: '热调用超时（毫秒）', embeddingWarmTimeoutMsHint: '已启动 Worker 后的单次调用超时。',
      embeddingQueueMax: 'embedding 队列上限', embeddingQueueMaxHint: '排队请求上限，超过返回队列满。',
      embeddingMaxFailures: 'embedding 失败熔断阈值', embeddingMaxFailuresHint: '连续失败多少次后打开熔断。',
      embeddingBreakerMs: 'embedding 熔断冷却（毫秒）', embeddingBreakerMsHint: '熔断后多久允许重试。',
      embeddingBatchSize: 'embedding 批大小', embeddingBatchSizeHint: '一次嵌入处理的最大文本数。',
      embeddingMinSim: '向量最低相似度', embeddingMinSimHint: '向量召回候选的最低相似度门槛。',
      embeddingTopK: '向量召回条数', embeddingTopKHint: '向量通道最多返回多少个候选。',
      embeddingVectorOnlyMin: '纯向量入选门槛', embeddingVectorOnlyMinHint: '无关键词命中的候选进入最终结果所需的相似度。',
      coreEnabled: '启用浮动核心', coreEnabledHint: '关闭后不注入、不维护浮动核心。',
      coreMinSources: '核心最少来源数', coreMinSourcesHint: '一条浮动核心至少需要多少个短期记忆来源。',
      dreamingMaxOutputTokens: 'Dreaming 初始输出 Token', dreamingMaxOutputTokensHint: '首次模型输出预算；截断后可升档。',
      dreamingMaxOutputTokensCap: 'Dreaming 输出上限', dreamingMaxOutputTokensCapHint: '自适应升档的绝对上限。',
      dreamingReasoningEffort: 'Dreaming 推理强度', dreamingReasoningEffortHint: '按模型支持选择 off/low/medium/high。',
      dreamingMaxPendingCore: 'Dreaming 待处理核心上限', dreamingMaxPendingCoreHint: '核心已满时最多延后多少条新增。',
      dreamingPendingAttempts: 'Dreaming 待处理尝试次数', dreamingPendingAttemptsHint: '同一待处理新增最多保留多少轮。',
      deepEnabled: '启用深度记忆', deepEnabledHint: '关闭后不再增量提取、整合和补偿。',
      deepIncrementalEnabled: '启用深度增量提取', deepIncrementalEnabledHint: '按回合增量提取长期项目、经历和回忆录。',
      deepMinPendingTurns: '深度提取触发回合数', deepMinPendingTurnsHint: '累计多少待处理回合后触发。',
      deepTurnsPerCall: '每次深度提取回合数', deepTurnsPerCallHint: '单次切片最多处理多少回合。',
      deepMaxOutputTokens: '深度初始输出 Token', deepMaxOutputTokensHint: '首次模型输出预算；截断后可升档。',
      deepMaxOutputTokensCap: '深度输出上限', deepMaxOutputTokensCapHint: '自适应升档的绝对上限。',
      deepPendingScanMs: '深度待处理扫描间隔（毫秒）', deepPendingScanMsHint: '没有新回合时最多多久扫描一次。',
      deepConsolidationEnabled: '启用深度周期整合', deepConsolidationEnabledHint: '2.4.2 起：每累计若干条真实新增短期记忆处理一批，只做重复检查、明确更正与关联，不改写原文。',
      deepConsolidationIntervalHours: '深度整合间隔（小时）[已停用]', deepConsolidationIntervalHoursHint: '2.4.2 起不再使用（旧配置仅为兼容保留）；新机制按新增条数分批，不受 72 小时间隔限制。',
      deepConsolidationMinEntries: '深度整合最少条目 [已停用]', deepConsolidationMinEntriesHint: '2.4.2 起不再使用（旧配置仅为兼容保留）；批次大小请改用「深度整合批次大小」。',
      deepConsolidationRunsPerDay: '深度整合每天批次数', deepConsolidationRunsPerDayHint: '每天最多启动几个整合批次（失败批次同样计入）。',
      deepConsolidationBatchSize: '深度整合批次大小', deepConsolidationBatchSizeHint: '每累计多少条真实新增短期记忆形成一个待整合批次（默认 15）。',
      deepConsolidationCandidateMax: '深度整合相关旧记忆上限', deepConsolidationCandidateMaxHint: '每批最多带多少条检索到的相关旧记忆进入模型输入（默认 20）。',
      deepConsolidationInputMaxBytes: '深度整合输入预算（字节）', deepConsolidationInputMaxBytesHint: '单批模型输入的字节上限，超出截断候选（默认 24000）。',
      deepReasoningEffort: '深度记忆推理强度', deepReasoningEffortHint: '按模型支持选择 off/low/medium/high。',
      deepTransientTtlHours: '近期状态 TTL（小时）', deepTransientTtlHoursHint: '近期状态类记忆多久后标记过期。',
      deepMemoirEnabled: '启用共同回忆录', deepMemoirEnabledHint: '关闭后不生成、不注入共同回忆录。',
      deepMemoirMinSignals: '回忆录最少信号数', deepMemoirMinSignalsHint: '一条共同回忆至少需要多少次独立信号。',
      memoirEnabled: '启用共同回忆录注入', memoirEnabledHint: '关闭后回忆录不进入检索/注入。',
      memoirMaxItems: 'Deep 整合参考条数', memoirMaxItemsHint: '仅限制后台整合读取的近期回忆目录，日记可持续保存。',
      memoryModelProvider: '后台记忆渠道', memoryModelProviderHint: '正式 Curator/Dreaming/深度记忆的模型渠道；只允许账号白名单。',
      memoryModel: '后台记忆模型', memoryModelHint: '正式记忆后台模型，当前允许 deepseek-flash。',
      memoryReasoningEffort: '后台推理强度', memoryReasoningEffortHint: '正式后台记忆任务的推理强度。',
    };

    const en = {
      nav: 'Memory',
      title: 'Memory',
      description: 'Applies only to the Feiyu workspace. Short-term memories store atomic facts; long-term memory is synthesized, deduplicated and updated by AI.',
      workspaceOnly: 'Memory is readable and writable only from a root session in the configured private workspace. This session is outside it, so content is hidden and actions are disabled.',
      loading: 'Reading settings…',
      unavailable: 'The memory plugin is not loaded.',
      readOnly: 'Settings are read-only in this deployment.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      saveFailed: 'Save failed. Check the values and try again.',
      reset: 'Reset to defaults',
      noChanges: 'Nothing to save.',
      noChange: 'No change; nothing was written.',
      invalidNumber: 'Enter an integer no smaller than {min}.',
      maxTooSmall: 'The total summary budget must exceed the workspace budget by at least 2000 B.',
      statusTitle: 'Memory status',
      refresh: 'Refresh',
      refreshing: 'Reading…',
      active: 'Short-term (active)',
      archived: 'Short-term (archived)',
      summary: 'Long-term size',
      versions: 'Long-term versions',
      summaryModeLabel: 'Long-term update mode',
      modeAuto: 'Auto-evolve',
      modeManual: 'Frozen',
      switchAuto: 'Resume auto-evolve',
      curatorLabel: 'Memory curation',
      curatorPending: '{turns} pending turns / {sessions} root sessions',
      parseErrors: '{count} corrupt records isolated; writes paused',
      indexPreview: 'Index preview',
      recent: 'Recent events',
      noSession: 'Open a session to read memory status.',
      noEntries: '(No active memories)',
      noSummary: '(No summary)',
      noEvents: '(No events)',
      entriesTitle: 'Short-term memory',
      activeList: 'Short-term (active)',
      deletedList: 'Short-term (deleted, restorable)',
      noDeleted: '(No deleted memories)',
      deleteBtn: 'Delete',
      confirmDelete: 'Confirm delete',
      restoreBtn: 'Restore',
      cancelBtn: 'Cancel',
      versionsTitle: 'Long-term version history',
      noVersions: '(No earlier versions)',
      rollbackBtn: 'Roll back',
      confirmRollback: 'Confirm rollback',
      softDeleteHint: 'Short-term deletion is soft: the text stays on disk and can be restored. Long-term claims supported only by a deleted memory are removed from injection.',
      readEmptyHint: 'Could not read the memory files from the configured memory directory (wrong workspace session or restricted file service). Memory itself still works.',
      hostReadOnly: 'Host authentication is unavailable; this page is read-only until DSH auth is repaired.',
      longTermTitle: 'Long-term memory',
      longTermHint: 'AI-synthesized understanding of the owner. Edited blocks are locked against automatic overwrite and can be unlocked individually.',
      longTermEdit: 'Edit long-term memory',
      longTermSave: 'Save and protect changes',
      longTermCancel: 'Cancel',
      longTermUnlock: 'Unlock',
      longTermDelete: 'Delete',
      longTermConfirmDelete: 'Confirm delete',
      longTermEmpty: 'No long-term memory yet.',
      longTermLocked: 'Locked',
      longTermSaved: 'Long-term memory updated',
      longTermDeleted: 'Long-term memory block deleted',
      longTermIndexError: 'Long-term version index is inconsistent; editing/rollback is paused. Run repair-summary-index first.',
      longTermForgotten: '{count} long-term claims forgotten',
      traceLabel: 'Trace',
      editBtn: 'Edit',
      historyBtn: 'History',
      saveBtn: 'Save',
      contentLabel: 'Content',
      summaryLabel: 'Summary',
      tagsLabel: 'Tags (comma separated)',
      quoteLabel: 'Quote (optional)',
      reasonLabel: 'Reason (optional)',
      editOk: 'Updated {id}',
      historyTitle: 'Edit history',
      noHistory: '(No edit history)',
      revertBtn: 'Revert',
      revertOk: 'Reverted before edit #{version}',
      deleteReason: 'Reason',
      actionBusy: 'Working…',
      deleteOk: 'Deleted {id}',
      restoreOk: 'Restored {id}',
      rollbackOk: 'Rolled back to version {version}',
      actionFailed: 'Action failed: {error}',
      bytes: 'B',
      statusError: 'Failed to read memory: {error}',
      filesUnavailable: 'The file service is unavailable; settings can still be edited.',
      indexInject: 'Inject memory index',
      indexInjectHint: 'Inject the active memory index into the first turn of a new session.',
      autoSummary: 'Auto-evolve long-term memory',
      autoSummaryHint: 'Allow the curator to synthesize long-term memory when short-term memory changes; freezing keeps the current version.',
      scopeMaxBytes: 'Workspace summary budget (B)',
      scopeMaxBytesHint: 'Maximum bytes for the Feiyu workspace summary; 0 = unlimited.',
      maxBytes: 'Total summary budget (B)',
      maxBytesHint: 'Upper bound for global plus workspace summaries.',
      maxActiveMemories: 'Active memory limit',
      maxActiveMemoriesHint: 'Oldest memories move to archive; nothing is deleted.',
      keepSummaryVersions: 'Summary versions kept',
      keepSummaryVersionsHint: 'How many old summaries summary_history keeps.',
      indexMaxBytes: 'Index byte limit',
      indexMaxBytesHint: 'Maximum bytes for the active memory index; 0 = unlimited.',
      indexMaxTokens: 'Index token limit',
      indexMaxTokensHint: 'Maximum tokens for the active memory index; 0 = unlimited.',
      configTitle: 'Memory settings',
      configHint: 'These changes are written to the current profile and take effect immediately.',
      pathNote: 'Memory files live in the configured memoryDir (default: .dsh/memories-feiyu in the workspace); changes are saved to the current DSH profile.',
      statusNote: 'Status reads are read-only and never modify memory files.',

      /* ---------- v2.0 ---------- */
      overviewTitle: 'Memory overview',
      overviewHint: 'Live state of short-term, archive, long-term, floating core and Dreaming (all from the backend).',
      layerShort: 'Short-term active',
      layerArchive: 'Archive',
      layerLong: 'Long-term',
      layerCore: 'Floating core',
      layerHits: 'Hits today',
      activeLimit: 'limit {max}',
      coreLimit: 'limit {max}',
      bytesSuffix: 'B',
      never: 'Never run',
      dreamLastRun: 'Last Dreaming',
      startsAt: 'started {time}',
      coreTitle: 'Floating core memory',
      coreHint: 'The current focus items Dreaming synthesizes from short-term memory, at most {max}. Items duplicating long-term memory are not injected; pinned items are never auto-edited or auto-deleted. It is a synthesis view, not a merge of short-term bodies.',
      coreEmpty: '(No floating core yet; Dreaming will synthesize it once there are new short-term memories)',
      coreAddBtn: 'New core item',
      coreNewTitle: 'New core item',
      coreEditTitle: 'Edit core item',
      coreSave: 'Save',
      corePin: 'Pin',
      coreUnpin: 'Unpin',
      corePinned: 'Pinned',
      coreHistoryBtn: 'History',
      coreDelete: 'Delete',
      coreConfirmDelete: 'Confirm delete',
      coreSources: 'Sources',
      coreSourcesLabel: 'Source short-term IDs (comma separated, at least 2)',
      coreTitleLabel: 'Title (≤30 chars)',
      coreBodyLabel: 'Body (≤400 chars)',
      coreHistoryEmpty: '(No change history)',
      coreRestoreBtn: 'Revert',
      coreSaved: 'Floating core updated',
      coreDeleted: 'Core item {id} deleted',
      coreHistoryTitle: 'Change history',
      coreBudget: '{bytes} B / {max} B',
      corePinnedNote: 'Pinned items are off-limits to automation',
      coreSourceCount: '{count} sources',
      sortLabel: 'Sort',
      sortActivity: 'By activity',
      sortTime: 'By time',
      activityLabel: 'activity {score} · {hits} hits · {ago}',
      today: 'today',
      yesterday: 'yesterday',
      daysAgo: '{days} days ago',
      archiveTitle: 'Archive',
      archiveHint: 'Archive is excluded from daily injection, default search and routine curation. It is only searched when you explicitly ask to recall the past. Recalling is not restoring.',
      archiveSearchPlaceholder: 'Search archive (keywords, topics, people)',
      archiveSearchBtn: 'Search',
      archiveClear: 'Clear',
      archiveSearchEmpty: '(No matching archived memories)',
      archiveEmpty: '(Archive is empty)',
      archiveRestoreBtn: 'Restore',
      archiveDemoteBtn: 'Move to archive',
      archiveRestored: 'Restored {id}',
      archiveDemoted: 'Archived {id}',
      archiveTotal: '{count} items · {bytes} B',
      archiveNoHost: 'Archive details need the host API; only file-level data is readable.',
      dreamTitle: 'Dreaming',
      dreamHint: 'Lower-frequency than the curator: consolidates repeated/related/high-frequency short-term memories, maintains the floating core and refines long-term understanding. Runs on schedule or on demand.',
      dreamRun: 'Run now',
      dreamForce: 'Ignore interval and thresholds',
      dreamDue: 'due',
      dreamIdle: 'not due',
      dreamRuns: 'Run history',
      dreamNoRuns: '(No runs yet)',
      dreamOps: '+{add} / ~{update} / -{remove}',
      dreamRevert: 'Revert',
      dreamConfirmRevert: 'Confirm revert',
      dreamRunOk: 'Dreaming finished: {status}',
      dreamRunSkipped: 'Dreaming skipped: {reason}',
      dreamRevertOk: 'Reverted {runId}',
      dreamStatusLine: 'status: {status} · core items {core}',
      dreamReasonLabel: 'Reason',
      dreamDuration: 'Duration',
      dreamErrors: 'Errors',
      dreamingEnabled: 'Enable Dreaming',
      dreamingEnabledHint: 'When off, no automatic consolidation and no floating-core maintenance (manual runs still work).',
      dreamingIntervalHours: 'Dreaming interval (hours)',
      dreamingIntervalHoursHint: 'Minimum gap for a deep pass when nothing new arrived.',
      dreamingMinNewMemories: 'New-memory trigger',
      dreamingMinNewMemoriesHint: 'Trigger a pass when this many short-term memories are new or changed.',
      dreamingHeatThreshold: 'Heat-change trigger',
      dreamingHeatThresholdHint: 'Run Dreaming when this many memories change their effective-hit count or last-hit time, not only when bodies change.',
      dreamingRunsPerDay: 'Max runs per day',
      dreamingRunsPerDayHint: 'Keeps Dreaming from spending too much model budget.',
      coreMaxItems: 'Core item limit',
      coreMaxItemsHint: 'How many floating-core items to keep (1–10).',
      coreMaxBytes: 'Core injection budget (B)',
      coreMaxBytesHint: 'Maximum bytes the floating core may take in a snapshot; 0 = unlimited.',
      coreItemMaxBytes: 'Per-item limit (B)',
      coreItemMaxBytesHint: 'Maximum bytes for one floating-core body.',
      usageHalfLifeDays: 'Activity half-life (days)',
      usageHalfLifeDaysHint: 'How fast the weight of the last effective reference decays.',
      hitStatsMode: 'Hit statistics usage',
      hitStatsModeHint: 'Observe only counts and displays hits; switch to enforce once paraphrase under-counting and ID mis-counting are validated.',
      hitModeObserve: 'Observe (no archiving)',
      hitModeEnforce: 'Drive archiving',
      hitObserveNote: 'Hit statistics: observing — counted and displayed only, never used for automatic archiving.',
      hitReasons: 'Hit sources: assistant {assistant} · user re-mention {user} · both {both}',
      archiveOverflowNote: '(capacity: {count} least-active memories moved to archive)',
      hitEnforceNote: 'Hit statistics: enforcing — activity and eviction order include hit counts.',
      usageDailyHitCap: 'Daily hit cap per memory',
      usageDailyHitCapHint: 'How many effective hits one memory may count per day, to avoid self-reinforcement.',
      activityGraceHours: 'Activity grace window (hours)',
      activityGraceHoursHint: 'Memories referenced/updated inside this window are not archived by capacity pressure (except under severe overflow).',
      archiveRecallLimit: 'Recall result limit',
      archiveRecallLimitHint: 'Default number of archived memories memory_recall returns.',
    };

    const DEFAULTS = {
      scopeMaxBytes: 12000, scopeMaxTokens: 4000, maxBytes: 14000, maxActiveMemories: 200, keepSummaryVersions: 30,
      injectIndex: true, indexMaxBytes: 40960, indexMaxTokens: 12000, autoSummary: true, maxSnapshotsPerSession: 8,
      retrievalEnabled: true, retrievalMaxBytes: 24000, retrievalMaxTokens: 6000, retrievalTopK: 6, retrievalMinScore: 2,
      retrievalCandidatesMax: 30, retrievalInjectMax: 12, retrievalContextTurns: 6, retrievalRelatedDepth: 2,
      retrievalHistoryBoost: 1.6, retrievalMaxPerTurn: 2, retrievalLogEnabled: true, retrievalLogMaxLines: 2000,
      assistedEnabled: false, assistedShadow: false, assistedTriggerMode: 'heuristic', assistedProvider: 'deepseek-official',
      assistedModel: 'deepseek-flash', assistedReasoningEffort: 'off', assistedPoolMax: 12, assistedMaxSelect: 12,
      assistedMaxOutputTokens: 1024, assistedTimeoutMs: 5000, assistedMaxConcurrent: 1, assistedBreakerThreshold: 3,
      assistedBreakerCooldownMs: 300000, assistedContextEnabled: true, assistedContextChars: 400,
      historyRebuildDir: '', embeddingEnabled: false, embeddingKeepAlive: false, embeddingThreads: 4, embeddingIdleSeconds: 900,
      embeddingColdTimeoutMs: 30000, embeddingWarmTimeoutMs: 8000, embeddingQueueMax: 8, embeddingMaxFailures: 3,
      embeddingBreakerMs: 600000, embeddingBatchSize: 16, embeddingMinSim: 0.3, embeddingTopK: 30, embeddingVectorOnlyMin: 0.62,
      hitStatsMode: 'observe', usageHalfLifeDays: 30, usageDailyHitCap: 5, activityGraceHours: 24,
      coreEnabled: true, coreMaxItems: 10, coreMaxBytes: 1600, coreItemMaxBytes: 600, coreMinSources: 2,
      dreamingEnabled: true, dreamingIntervalHours: 24, dreamingMinNewMemories: 6, dreamingRunsPerDay: 2,
      dreamingHeatThreshold: 3, dreamingMaxOutputTokens: 6000, dreamingMaxOutputTokensCap: 16000,
      dreamingReasoningEffort: 'low', dreamingMaxPendingCore: 12, dreamingPendingAttempts: 3, archiveRecallLimit: 20,
      deepEnabled: true, deepIncrementalEnabled: true, deepMinPendingTurns: 3, deepTurnsPerCall: 6,
      deepMaxOutputTokens: 4000, deepMaxOutputTokensCap: 12000, deepPendingScanMs: 900000,
      deepConsolidationEnabled: true, deepConsolidationIntervalHours: 72, deepConsolidationMinEntries: 12,
      deepConsolidationRunsPerDay: 2, deepConsolidationBatchSize: 15, deepConsolidationCandidateMax: 20, deepConsolidationInputMaxBytes: 24000,
      deepReasoningEffort: 'low', deepTransientTtlHours: 720,
      deepMemoirEnabled: true, deepMemoirMinSignals: 2, memoirEnabled: true, memoirMaxItems: 400,
      memoryModelProvider: '', memoryModel: '', memoryReasoningEffort: '',
    };

    const FIELD_GROUPS = {
      management: [
        'injectIndex', 'autoSummary', 'scopeMaxBytes', 'maxBytes', 'maxActiveMemories', 'keepSummaryVersions',
        'indexMaxBytes', 'indexMaxTokens', 'coreEnabled', 'coreMaxItems', 'coreMaxBytes', 'coreItemMaxBytes',
        'coreMinSources', 'usageHalfLifeDays', 'hitStatsMode', 'usageDailyHitCap', 'activityGraceHours',
        'archiveRecallLimit', 'memoirEnabled', 'memoirMaxItems',
      ],
      retrieval: [
        'retrievalEnabled', 'retrievalMaxBytes', 'retrievalMaxTokens', 'retrievalTopK', 'retrievalMinScore',
        'retrievalCandidatesMax', 'retrievalInjectMax', 'retrievalContextTurns', 'retrievalRelatedDepth',
        'retrievalHistoryBoost', 'retrievalMaxPerTurn', 'retrievalLogEnabled', 'retrievalLogMaxLines',
      ],
      embedding: [
        'embeddingEnabled', 'embeddingKeepAlive', 'embeddingThreads', 'embeddingIdleSeconds', 'embeddingColdTimeoutMs',
        'embeddingWarmTimeoutMs', 'embeddingQueueMax', 'embeddingMaxFailures', 'embeddingBreakerMs',
        'embeddingBatchSize', 'embeddingMinSim', 'embeddingTopK', 'embeddingVectorOnlyMin',
      ],
      assisted: [
        'assistedEnabled', 'assistedShadow', 'assistedTriggerMode', 'assistedProvider', 'assistedModel',
        'assistedReasoningEffort', 'assistedPoolMax', 'assistedMaxSelect', 'assistedMaxOutputTokens',
        'assistedTimeoutMs', 'assistedMaxConcurrent', 'assistedBreakerThreshold', 'assistedBreakerCooldownMs',
        'assistedContextEnabled', 'assistedContextChars',
      ],
      organize: [
        'dreamingEnabled', 'dreamingIntervalHours', 'dreamingMinNewMemories', 'dreamingHeatThreshold',
        'dreamingRunsPerDay', 'dreamingMaxOutputTokens', 'dreamingMaxOutputTokensCap', 'dreamingReasoningEffort',
        'dreamingMaxPendingCore', 'dreamingPendingAttempts', 'deepEnabled', 'deepIncrementalEnabled',
        'deepMinPendingTurns', 'deepTurnsPerCall', 'deepMaxOutputTokens', 'deepMaxOutputTokensCap', 'deepPendingScanMs',
        'deepConsolidationEnabled', 'deepConsolidationIntervalHours', 'deepConsolidationMinEntries',
        'deepConsolidationRunsPerDay', 'deepConsolidationBatchSize', 'deepConsolidationCandidateMax', 'deepConsolidationInputMaxBytes',
        'deepReasoningEffort', 'deepTransientTtlHours', 'deepMemoirEnabled',
        'deepMemoirMinSignals', 'memoryModelProvider', 'memoryModel', 'memoryReasoningEffort',
      ],
      history: ['historyRebuildDir'],
      advanced: ['scopeMaxTokens'],
    };

    const BOOLEAN_FIELDS = new Set([
      'injectIndex', 'autoSummary', 'retrievalEnabled', 'retrievalLogEnabled', 'assistedEnabled', 'assistedShadow',
      'assistedContextEnabled', 'embeddingEnabled', 'embeddingKeepAlive', 'coreEnabled', 'dreamingEnabled',
      'deepEnabled', 'deepIncrementalEnabled', 'deepConsolidationEnabled', 'deepMemoirEnabled', 'memoirEnabled',
    ]);
    const FLOAT_FIELDS = new Set(['retrievalHistoryBoost', 'embeddingMinSim', 'embeddingVectorOnlyMin']);
    const FIELD_OPTIONS = {
      hitStatsMode: [{ value: 'observe', label: 'hitModeObserve' }, { value: 'enforce', label: 'hitModeEnforce' }],
      assistedTriggerMode: [{ value: 'off', label: 'triggerOff' }, { value: 'heuristic', label: 'triggerHeuristic' }, { value: 'always', label: 'triggerAlways' }],
      assistedProvider: [{ value: 'deepseek-account', label: 'providerAccount' }, { value: 'deepseek-official', label: 'providerOfficial' }],
      assistedModel: [{ value: 'deepseek-flash', label: 'modelFlash' }],
      assistedReasoningEffort: [{ value: 'off', label: 'effortOff' }, { value: 'low', label: 'effortLow' }, { value: 'high', label: 'effortHigh' }, { value: 'max', label: 'effortMax' }],
      memoryModelProvider: [{ value: '', label: 'safeDefault' }, { value: 'deepseek-account', label: 'providerAccount' }],
      memoryModel: [{ value: '', label: 'safeDefault' }, { value: 'deepseek-flash', label: 'modelFlash' }],
      memoryReasoningEffort: [{ value: '', label: 'safeDefault' }, { value: 'off', label: 'effortOff' }, { value: 'low', label: 'effortLow' }, { value: 'high', label: 'effortHigh' }, { value: 'max', label: 'effortMax' }],
      dreamingReasoningEffort: [{ value: 'off', label: 'effortOff' }, { value: 'low', label: 'effortLow' }, { value: 'medium', label: 'effortMedium' }, { value: 'high', label: 'effortHigh' }],
      deepReasoningEffort: [{ value: 'off', label: 'effortOff' }, { value: 'low', label: 'effortLow' }, { value: 'medium', label: 'effortMedium' }, { value: 'high', label: 'effortHigh' }],
    };
    const FIELD_BOUNDS = {
      maxBytes: { min: 0 }, scopeMaxBytes: { min: 0 }, scopeMaxTokens: { min: 0 }, indexMaxBytes: { min: 0 }, indexMaxTokens: { min: 0 },
      coreMaxBytes: { min: 0 }, coreMaxItems: { min: 1, max: 10 }, coreMinSources: { min: 1 }, coreItemMaxBytes: { min: 120 },
      maxActiveMemories: { min: 1 }, keepSummaryVersions: { min: 1 }, activityGraceHours: { min: 0 },
      retrievalMaxBytes: { min: 0 }, retrievalMaxTokens: { min: 0 }, retrievalTopK: { min: 1 }, retrievalMinScore: { min: 1 },
      retrievalCandidatesMax: { min: 1, max: 200 }, retrievalInjectMax: { min: 1, max: 50 }, retrievalContextTurns: { min: 0, max: 20 },
      retrievalRelatedDepth: { min: 0, max: 4 }, retrievalHistoryBoost: { min: 1, max: 4 }, retrievalMaxPerTurn: { min: 1, max: 6 },
      retrievalLogMaxLines: { min: 100 }, embeddingThreads: { min: 1, max: 16 }, embeddingIdleSeconds: { min: 30, max: 86400 },
      embeddingColdTimeoutMs: { min: 2000, max: 180000 }, embeddingWarmTimeoutMs: { min: 500, max: 60000 },
      embeddingQueueMax: { min: 1, max: 64 }, embeddingMaxFailures: { min: 1, max: 10 }, embeddingBreakerMs: { min: 10000 },
      embeddingBatchSize: { min: 1, max: 64 }, embeddingMinSim: { min: 0.05, max: 0.95 }, embeddingTopK: { min: 1, max: 200 },
      embeddingVectorOnlyMin: { min: 0.3, max: 0.95 }, assistedPoolMax: { min: 1, max: 100 }, assistedMaxSelect: { min: 1, max: 50 },
      assistedMaxOutputTokens: { min: 64, max: 16000 }, assistedTimeoutMs: { min: 100, max: 120000 },
      assistedMaxConcurrent: { min: 1, max: 4 }, assistedBreakerThreshold: { min: 1, max: 20 },
      assistedBreakerCooldownMs: { min: 1000, max: 3600000 }, assistedContextChars: { min: 1, max: 4000 },
      usageHalfLifeDays: { min: 1 }, usageDailyHitCap: { min: 1 }, archiveRecallLimit: { min: 1 }, memoirMaxItems: { min: 1 },
      dreamingIntervalHours: { min: 1 }, dreamingMinNewMemories: { min: 1 }, dreamingRunsPerDay: { min: 1 },
      dreamingHeatThreshold: { min: 1 }, dreamingMaxOutputTokens: { min: 200 }, dreamingMaxOutputTokensCap: { min: 200 },
      dreamingMaxPendingCore: { min: 1 }, dreamingPendingAttempts: { min: 1 }, deepMinPendingTurns: { min: 1 },
      deepTurnsPerCall: { min: 1, max: 50 }, deepMaxOutputTokens: { min: 200 }, deepMaxOutputTokensCap: { min: 200 },
      deepPendingScanMs: { min: 60000 }, deepConsolidationIntervalHours: { min: 1 }, deepConsolidationMinEntries: { min: 1 },
      deepConsolidationRunsPerDay: { min: 1 }, deepConsolidationBatchSize: { min: 1 }, deepConsolidationCandidateMax: { min: 0 }, deepConsolidationInputMaxBytes: { min: 2000 },
      deepTransientTtlHours: { min: 1 }, deepMemoirMinSignals: { min: 1 },
    };
    const FIELD_DEFS = Object.entries(FIELD_GROUPS).flatMap(([group, keys]) => keys.map((key) => {
      const label = key === 'injectIndex' ? 'indexInject' : key;
      const hint = key === 'injectIndex' ? 'indexInjectHint' : `${key}Hint`;
      const spec = { key, group, label, hint };
      if (BOOLEAN_FIELDS.has(key)) return { ...spec, kind: 'boolean' };
      if (FIELD_OPTIONS[key]) return { ...spec, kind: 'select', options: FIELD_OPTIONS[key] };
      if (key === 'historyRebuildDir') return { ...spec, kind: 'text' };
      if (FLOAT_FIELDS.has(key)) return { ...spec, kind: 'float', ...(FIELD_BOUNDS[key] ?? { min: 0 }) };
      return { ...spec, kind: 'number', ...(FIELD_BOUNDS[key] ?? { min: 1 }) };
    }));

    // 兼容旧版设置页测试与源码索引（新实现按 FIELD_GROUPS 动态生成控件）：
    // key: 'coreMaxItems' key: 'coreMaxBytes' key: 'coreItemMaxBytes' key: 'usageHalfLifeDays'
    // key: 'usageDailyHitCap' key: 'activityGraceHours' key: 'dreamingEnabled' key: 'dreamingIntervalHours'
    // key: 'dreamingMinNewMemories' key: 'dreamingRunsPerDay' key: 'archiveRecallLimit'

    const LEGACY_FIELDS = [
      'maxSnapshotsPerSession', 'digestTotalBytes', 'digestTotalTokens', 'maxDigestMessages',
      'digestIntervalTurns', 'digestRecentEntries', 'digestSummaryMaxBytes',
    ];
    const READONLY_FIELDS = [
      'retrievalMaxQueryChars', 'forgetSimilarityThreshold', 'embeddingModelTag', 'embeddingModelVersion', 'embeddingDim',
      'embeddingPython', 'embeddingWorker', 'embeddingModelDir', 'curatorEnabled', 'curatorBackfill', 'curatorThresholdTurns',
      'curatorSessionsPerBatch', 'curatorBatchesPerRun', 'curatorTurnsPerSlice', 'curatorMaxOutputTokens', 'curatorTimeoutMs',
      'longTermMode', 'longTermMaxOutputTokens',
    ];

    const COLORS = {
      text: 'var(--dsw-alias-label-primary, #e8e8e8)',
      muted: 'var(--dsw-alias-label-secondary, #9a9a9a)',
      faint: 'var(--dsw-alias-label-tertiary, #777)',
      surface: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.04))',
      surfaceAlt: 'var(--dsw-alias-bg-layer-3, rgba(255,255,255,0.06))',
      border: 'var(--dsw-alias-border-secondary, rgba(255,255,255,0.12))',
      accent: 'var(--dsw-alias-brand-primary-new-color, #4176e6)',
      danger: 'var(--dsw-alias-label-danger, #ff7b72)',
      success: 'var(--dsw-alias-label-success, #61c454)',
    };

    function format(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (_, key) => String(values?.[key] ?? ''));
    }

    function stripHeader(text) {
      return String(text ?? '')
        .split('\n')
        .filter((line) => !line.startsWith('<!-- feiyu-summary v1') && !line.startsWith('<!-- feiyu-raw v1') && !line.startsWith('<!-- feiyu-archive v1'))
        .join('\n')
        .trim();
    }

    function fieldOf(block, label) {
      const match = new RegExp(`^- ${label}[:：]\\s?(.*)$`, 'm').exec(block);
      return match ? match[1].trim() : '';
    }

    function parseEntries(raw) {
      const text = String(raw ?? '');
      const pattern = /^## (mem-[0-9a-f]{8})\s*$/gm;
      const heads = [];
      let match;
      while ((match = pattern.exec(text)) !== null) {
        heads.push({ id: match[1], start: match.index, end: pattern.lastIndex });
      }
      return heads.map((head, index) => {
        const block = text.slice(head.end, index + 1 < heads.length ? heads[index + 1].start : text.length);
        return {
          id: head.id,
          createdAt: fieldOf(block, '创建'),
          tags: fieldOf(block, '标签'),
          summary: fieldOf(block, '概述'),
          status: fieldOf(block, '状态') === 'deleted' ? 'deleted' : 'active',
          deletedAt: fieldOf(block, '删除于'),
          deleteReason: fieldOf(block, '删除原因'),
        };
      });
    }

    function displayTime(value) {
      const text = String(value ?? '');
      return text.length >= 16 ? `${text.slice(0, 10)} ${text.slice(11, 16)}` : text;
    }

    function indexLine(entry) {
      return `- ${entry.id} · ${displayTime(entry.createdAt)} · ${entry.tags || '无标签'} · ${entry.summary || '（无概述）'}`;
    }

    function decode(bytes) {
      return new TextDecoder('utf-8').decode(bytes);
    }

    function useScopeSnapshot(scope) {
      const [snapshot, setSnapshot] = useState(() => scope.getSnapshot());
      useEffect(() => {
        setSnapshot(scope.getSnapshot());
        return scope.subscribe(() => setSnapshot(scope.getSnapshot()));
      }, [scope]);
      return snapshot;
    }

    function useMemoryStatus(loadMemory, sessionKey) {
      const [state, setState] = useState({
        status: sessionKey ? 'loading' : 'no-session',
        data: null,
        error: '',
      });
      const abortRef = useRef();

      const refresh = useCallback(async () => {
        abortRef.current?.abort();
        if (!sessionKey) {
          setState({ status: 'no-session', data: null, error: '' });
          return;
        }
        const controller = new AbortController();
        abortRef.current = controller;
        setState((previous) => ({ ...previous, status: 'loading', error: '' }));
        try {
          const data = await loadMemory(sessionKey.split('|').filter(Boolean), controller.signal);
          if (!controller.signal.aborted) setState({ status: 'ready', data, error: '' });
        } catch (error) {
          if (controller.signal.aborted) return;
          setState({ status: 'error', data: null, error: String(error?.message ?? error) });
        }
      }, [loadMemory, sessionKey]);

      useEffect(() => {
        void refresh();
        return () => abortRef.current?.abort();
      }, [refresh]);

      return [state, refresh];
    }

    function Metric({ label, value, suffix }) {
      return h('div', {
        style: {
          background: COLORS.surface,
          border: `1px solid ${COLORS.border}`,
          borderRadius: 10,
          padding: '12px 14px',
          minWidth: 0,
        },
      }, [
        h('div', { key: 'label', style: { color: COLORS.muted, fontSize: 12, marginBottom: 6 } }, label),
        h('div', { key: 'value', style: { color: COLORS.text, fontSize: 22, fontWeight: 600, lineHeight: 1.15 } },
          value === undefined || value === null ? '—' : `${value}${suffix ? ` ${suffix}` : ''}`),
      ]);
    }

    function Toggle({ checked, onChange, disabled, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled,
        onClick: () => onChange(!checked),
        style: {
          width: 42,
          height: 24,
          borderRadius: 12,
          border: 'none',
          padding: 0,
          position: 'relative',
          flex: '0 0 auto',
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.5 : 1,
          background: checked ? COLORS.accent : COLORS.surfaceAlt,
          transition: 'background .15s ease',
        },
      }, h('span', {
        style: {
          position: 'absolute',
          top: 3,
          left: checked ? 21 : 3,
          width: 18,
          height: 18,
          borderRadius: '50%',
          background: '#fff',
          boxShadow: '0 1px 3px rgba(0,0,0,.35)',
          transition: 'left .15s ease',
        },
      }));
    }

    function FieldRow({ label, hint, error, children }) {
      return h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 24,
          padding: '12px 0',
          borderBottom: `1px solid ${COLORS.border}`,
        },
      }, [
        h('div', { key: 'copy', style: { minWidth: 0 } }, [
          h('div', { key: 'label', style: { color: COLORS.text, fontSize: 14, fontWeight: 500 } }, label),
          hint ? h('div', { key: 'hint', style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.5, marginTop: 3 } }, hint) : null,
          error ? h('div', { key: 'error', style: { color: COLORS.danger, fontSize: 12, marginTop: 4 } }, error) : null,
        ]),
        h('div', { key: 'control', style: { flex: '0 0 auto', paddingTop: 1 } }, children),
      ]);
    }

    function DiaryReader({ request, back }) {
      const [params, setParams] = useState({ date: '', query: '', includeArchived: false });
      const [draft, setDraft] = useState('');
      const [page, setPage] = useState(null);
      const [error, setError] = useState('');
      const [month, setMonth] = useState('');
      useEffect(() => {
        let live = true;
        setError('');
        setPage(null);
        request('diary', params).then(({ diary }) => {
          if (!live) return;
          // 关闭归档后，若当日只剩归档，优先回到同月最近的可见日期。
          if (params.date && !diary.moments.length && diary.days.length) {
            const sameMonth = diary.days.filter(d => d.date.startsWith(params.date.slice(0, 7) + '-')).at(-1);
            setParams(prev => ({ ...prev, date: sameMonth?.date || '' }));
            return;
          }
          setPage(diary);
          const last = diary.days.filter(d => d.date !== 'undated').at(-1);
          setMonth((diary.date === 'undated' ? last?.date : diary.date)?.slice(0, 7) || '');
        }).catch(err => { if (live) setError(String(err.message ?? err)); });
        return () => { live = false; };
      }, [params, request]);

      const go = date => setParams(prev => ({ ...prev, date }));
      const dates = new Map((page?.days ?? []).map(d => [d.date, d.count]));
      const known = [...dates.keys()].filter(d => d !== 'undated');
      const months = [...new Set(known.map(d => d.slice(0, 7)))];
      const selected = page?.date || '';
      const previous = known.filter(d => d < selected).at(-1);
      const next = known.find(d => d > selected);
      const control = { font: 'inherit', background: COLORS.surfaceAlt, color: COLORS.text,
        border: '1px solid ' + COLORS.border, borderRadius: 8, padding: '7px 11px', minWidth: 0, maxWidth: '100%' };
      const row = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 };
      const muted = { color: COLORS.muted, fontSize: 12 };
      const button = (text, click, disabled = false, style = {}, attrs = {}) => h('button', {
        type: 'button', onClick: click, disabled,
        style: { ...control, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.45 : 1, ...style }, ...attrs,
      }, text);
      const plain = { background: 'transparent', border: 'none', padding: 0, color: COLORS.muted };
      const when = value => value === 'undated' ? '日期待定' : value;
      const weekdays = [...'一二三四五六日'];
      const [year, mon] = month.split('-').map(Number);
      const offset = month ? (new Date(Date.UTC(year, mon - 1, 1)).getUTCDay() + 6) % 7 : 0;
      const count = month ? new Date(Date.UTC(year, mon, 0)).getUTCDate() : 0;
      const records = page?.moments ?? [];
      const total = [...dates.values()].reduce((a,b) => a + b, 0);
      const heading = !selected ? '暂无日记' : selected === 'undated' ? '日期待定' :
        selected.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, '$1 年 $2 月 $3 日');
      return h('section', { 'aria-label': '共同日记', style: { color: COLORS.text, fontSize: 14, lineHeight: 1.55, paddingBottom: 24 } },
        h('div', { style: { ...row, justifyContent: 'space-between' } },
          button('‹  返回记忆', back, false, plain),
          h('span', { style: muted }, '共同回忆录  /  只读')),
        h('h2', { style: { fontSize: 24, letterSpacing: 1, margin: '17px 0 16px' } }, '共同日记'),
        h('form', { style: { ...row, marginBottom: 22 }, onSubmit: e => {
          e.preventDefault(); setParams({ ...params, query: draft.trim(), date: '' });
        } },
          h('input', { type: 'search', 'aria-label': '搜索日记', maxLength: 120, placeholder: '搜索日期、标题、原话或经过',
            value: draft, onChange: e => setDraft(e.target.value), style: { ...control, flex: '1 1 210px' } }),
          h('button', { type: 'submit', style: { ...control, cursor: 'pointer' } }, '查找'),
          params.query && button('清除', () => { setDraft(''); setParams({ ...params, query: '', date: '' }); }),
          h('label', { style: { ...row, marginLeft: 4, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: params.includeArchived, onChange: e =>
              setParams({ ...params, includeArchived: e.target.checked, date: selected }) }), '含归档')),
        error ? h('div', { role: 'alert' }, error, ' ', button('重试', () => setParams({ ...params }))) :
        !page ? h('p', { role: 'status' }, '正在翻阅…') :
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 26, alignItems: 'flex-start' } },
          h('aside', { style: { flex: '1 1 238px', minWidth: 0, padding: 16, borderRadius: 14,
            background: COLORS.surface, border: '1px solid ' + COLORS.border } },
            month && h('div', { style: { ...row, justifyContent: 'space-between', marginBottom: 15 } },
              h('select', { 'aria-label': '跳转月份', value: month, onChange: e => {
                const monthKey = e.target.value;
                go(known.filter(day => day.startsWith(monthKey + '-')).at(-1));
              },
                style: { ...control, fontWeight: 600 } },
                [...months].reverse().map(m => h('option', { key: m, value: m, style: { background: 'Canvas', color: 'CanvasText' } },
                  m.replace('-', ' 年 ') + ' 月'))),
              button('最近一天', () => go(''), false, plain)),
            month && h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(7,minmax(0,1fr))',
              gap: 3, textAlign: 'center', fontVariantNumeric: 'tabular-nums' } },
              weekdays.map(d => h('span', { key: d, style: { ...muted, paddingBottom: 6 } }, d)),
              Array.from({ length: offset }, (_, i) => h('span', { key: 'pad' + i })),
              Array.from({ length: count }, (_, i) => {
                const d = month + '-' + String(i + 1).padStart(2, '0');
                const active = d === selected;
                return button(i + 1, () => go(d), !dates.has(d), {
                  padding: '6px 0', border: 'none', fontWeight: dates.has(d) ? 650 : 400,
                  background: active ? COLORS.accent : dates.has(d) ? COLORS.surfaceAlt : 'transparent',
                  color: active ? 'white' : dates.has(d) ? COLORS.text : COLORS.muted,
                }, { key: d, 'aria-label': d, 'aria-pressed': active, title: (dates.get(d) || 0) + ' 条回忆' });
              })),
            dates.has('undated') && button('日期待定 · ' + dates.get('undated'), () => go('undated'), false, { marginTop: 10 }),
            h('div', { style: { ...muted, marginTop: 14, borderTop: '1px solid ' + COLORS.border, paddingTop: 12 } },
              (params.query ? '匹配结果 · ' : '') + known.length + ' 天 · ' + total + ' 条回忆　北京时间')),
          h('article', { style: { flex: '3 1 390px', minWidth: 0, overflowWrap: 'anywhere' } },
            h('div', { style: { ...row, justifyContent: 'space-between' } },
              h('h3', { style: { margin: 0, fontSize: 19 } }, heading),
              h('div', { style: row }, button('‹ 上一天', () => go(previous), !previous), button('下一天 ›', () => go(next), !next))),
            h('div', { style: { ...muted, margin: '5px 0 20px' } },
              records.length ? (params.query ? '匹配「' + params.query + '」 · ' : '') + records.length + ' 个片段' :
                params.query ? '没有匹配的回忆，试试其他关键词。' : '这一天还没有记录。'),
            records.map((item, index) => h('section', { key: item.ids[0], style: { position: 'relative', padding: '0 0 23px 21px',
              marginLeft: 5, borderLeft: '1px solid ' + (index + 1 === records.length ? 'transparent' : COLORS.border) } },
              h('span', { style: { position: 'absolute', width: 9, height: 9, borderRadius: 9, background: COLORS.accent, top: 6, left: -5 } }),
              h('div', { style: { ...row, marginBottom: 6 } },
                h('span', { style: { ...muted, fontVariantNumeric: 'tabular-nums' } },
                  item.clock || (selected === 'undated' ? item.at : item.at === selected ? '未记时刻' : item.at)),
                h('strong', { style: { fontSize: 16 } }, item.title),
                item.archived && h('span', { style: muted }, '已归档')),
              h('div', { style: { lineHeight: 1.85, whiteSpace: 'pre-wrap', fontSize: 15 } },
                item.background && h('p', { style: { margin: '5px 0', color: COLORS.muted } }, item.background),
                item.course && h('p', { style: { margin: '5px 0' } }, item.course),
                item.quote && h('blockquote', { style: { margin: '10px 0', borderLeft: '2px solid ' + COLORS.accent,
                  background: COLORS.surface, padding: '8px 14px' } }, item.quote),
                item.followup && h('p', { style: { margin: '7px 0' } }, h('strong', { style: muted }, '后续　'), item.followup)),
              h('details', { style: muted }, h('summary', { style: { cursor: 'pointer', width: 'fit-content' } }, '查看来源'),
                item.at, ' · ', item.ids.join('、')))),
            page.linked.length > 0 && h('div', { style: row }, h('span', { style: muted }, '有关联的日子'),
              page.linked.map(day => button(when(day), () => go(day), false, {}, { key: day }))))));
    }

    function MemorySection(props) {
      const { scope, loadMemory, workspaceAllowed } = props;
      const t = props.t ?? ((key) => zh[key] ?? key);
      const initialAllowed = typeof workspaceAllowed === 'function' ? workspaceAllowed() : true;
      const snapshot = useScopeSnapshot(scope);
      const [draft, setDraft] = useState({});
      const [message, setMessage] = useState('');
      const [busy, setBusy] = useState(false);

      // 先让 Host 返回真实 privateWorkspace，再判断当前会话是否属于该工作区。
      const sessionKey = 'host';

      const [status, refreshStatus] = useMemoryStatus(loadMemory, sessionKey);
      const allowed = status.data?.workspaceAllowed ?? initialAllowed;
      const [confirm, setConfirm] = useState(null);
      const [actionMsg, setActionMsg] = useState(null);
      const [actionBusy, setActionBusy] = useState(false);
      const [editing, setEditing] = useState(null);
      const [historyFor, setHistoryFor] = useState(null);
      const [longTermEditing, setLongTermEditing] = useState(false);
      const [longTermDraft, setLongTermDraft] = useState('');
      // v2.0
      const [sortMode, setSortMode] = useState('activity');
      const [coreEditing, setCoreEditing] = useState(null);
      const [coreHistoryFor, setCoreHistoryFor] = useState(null);
      const [archiveQuery, setArchiveQuery] = useState('');
      const [archiveData, setArchiveData] = useState(null);
      const [readingDiary, setReadingDiary] = useState(false);
      useEffect(() => {
        if (!readingDiary || !props.subscribeSessions) return;
        return props.subscribeSessions(() => {
          if (!workspaceAllowed?.(status.data?.privateWorkspace, true)) setReadingDiary(false);
        });
      }, [readingDiary, props.subscribeSessions, workspaceAllowed, status.data?.privateWorkspace]);
      const [dreamForce, setDreamForce] = useState(false);
      // 所有 hook 必须在任何条件 return 之前调用：冷库自动刷新用 ref，避免在
      // workspaceOnly 的提前返回之后注册 hook。
      const archiveReloadRef = useRef(() => {});
      useEffect(() => {
        if (status.status !== 'ready' || !status.data) return;
        if (status.data.workspaceAllowed === false) return;
        if (status.data.hostAuth === 'unavailable') return;
        archiveReloadRef.current();
      }, [status.status, status.data?.archive?.total]);

      useEffect(() => {
        setDraft({});
        setMessage('');
      }, [snapshot.revision]);

      const values = snapshot.value ?? {};
      const readValue = (key) => (draft[key] !== undefined ? draft[key] : values[key]);
      const readNumber = (key) => {
        const value = readValue(key);
        return value === undefined || value === '' ? '' : String(value);
      };

      const save = async () => {
        if (!snapshot.writable || busy) return;
        const ops = [];
        const errors = {};
        for (const field of FIELD_DEFS) {
          if (draft[field.key] === undefined) continue;
          let value = draft[field.key];
          if (field.kind === 'number' || field.kind === 'float') {
            const parsed = Number(value);
            const max = field.max ?? Number.POSITIVE_INFINITY;
            if (!Number.isFinite(parsed) || (field.kind === 'number' && !Number.isSafeInteger(parsed))
                || parsed < field.min || parsed > max) {
              errors[field.key] = format(t('invalidNumberRange'), { min: field.min, max: Number.isFinite(max) ? max : '∞' });
              continue;
            }
            value = parsed;
          }
          if (field.kind === 'text') value = String(value ?? '').trim();
          if (String(value) === String(values[field.key])) continue;
          ops.push({ op: 'set', path: [field.key], value });
        }
        const scopeBytes = Number(readValue('scopeMaxBytes'));
        const totalBytes = Number(readValue('maxBytes'));
        if (totalBytes > 0 && Number.isFinite(scopeBytes) && Number.isFinite(totalBytes) && totalBytes < scopeBytes + 2000) {
          errors.maxBytes = t('maxTooSmall');
        }
        if (Object.keys(errors).length > 0) {
          setMessage('');
          setDraft((previous) => ({ ...previous, __errors: errors }));
          return;
        }
        if (ops.length === 0) {
          setMessage(t('noChanges'));
          return;
        }
        setBusy(true);
        setMessage('');
        try {
          const accepted = await scope.mutate(ops);
          if (accepted) {
            setMessage(t('saved'));
            setDraft({});
          } else {
            setMessage(t('saveFailed'));
          }
        } catch (error) {
          setMessage(`${t('saveFailed')} ${String(error?.message ?? error)}`);
        } finally {
          setBusy(false);
        }
      };

      const resetGroup = async (groupKey) => {
        if (!snapshot.writable || busy) return;
        setBusy(true);
        setMessage('');
        try {
          const defs = FIELD_DEFS.filter((field) => field.group === groupKey);
          const ops = defs.map((field) => ({ op: 'set', path: [field.key], value: DEFAULTS[field.key] }));
          const accepted = ops.length === 0 ? true : await scope.mutate(ops);
          setMessage(accepted ? t('saved') : t('saveFailed'));
          if (accepted) setDraft({});
        } catch (error) {
          setMessage(`${t('saveFailed')} ${String(error?.message ?? error)}`);
        } finally {
          setBusy(false);
        }
      };

      const errors = draft.__errors ?? {};
      const data = status.data;
      if (data && data.workspaceAllowed === false) {
        return h('div', { style: { color: COLORS.muted, fontSize: 13, lineHeight: 1.6, padding: '12px 0' } }, t('workspaceOnly'));
      }
      const canReadDiary = allowed && data?.hostAuth === 'ok' && !!data?.privateWorkspace
        && workspaceAllowed?.(data.privateWorkspace, true);
      if (readingDiary && canReadDiary) {
        return h(DiaryReader, { request: props.memoryAction, back: () => setReadingDiary(false) });
      }
      const indexEntries = data?.indexEntries ?? [];
      const activeEntries = data?.active ?? [];
      const deletedEntries = data?.deleted ?? [];
      const versionNames = data?.versionNames ?? [];
      const memoryAction = props.memoryAction;
      const hostWritable = allowed && data?.hostAuth !== 'unavailable';
      const longTermWritable = hostWritable && data?.longTerm?.indexOk !== false;

      /* ---------- v2.0 共用小工具 ---------- */
      const agoLabel = (iso) => {
        const ms = Date.parse(String(iso ?? ''));
        if (!Number.isFinite(ms)) return t('never');
        const days = (Date.now() - ms) / 86_400_000;
        if (days < 1) return t('today');
        if (days < 2) return t('yesterday');
        return format(t('daysAgo'), { days: Math.floor(days) });
      };
      const coreStats = data?.core ?? null;
      const coreItems = coreStats?.items ?? [];
      const usageStats = data?.usage ?? null;
      const limits = data?.limits ?? { maxActiveMemories: 200, coreMaxItems: 10, coreMaxBytes: 1600, archiveRecallLimit: 20 };
      const dreaming = data?.dreaming ?? null;
      const archiveSummary = data?.archive ?? { total: 0, active: 0, deleted: 0, bytes: 0 };
      const sortedActive = sortMode === 'time'
        ? [...activeEntries].sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))
        : activeEntries;

      const section = (key, title, hint, children, extra) => h('section', {
        key,
        style: { background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 12, padding: 16 },
      }, [
        h('div', { key: 'head', style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, marginBottom: 10 } }, [
          h('div', { key: 'copy' }, [
            h('h3', { key: 'title', style: { margin: 0, fontSize: 15, fontWeight: 600 } }, title),
            hint ? h('div', { key: 'hint', style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.5, marginTop: 3 } }, hint) : null,
          ]),
          extra ? h('div', { key: 'extra', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' } }, extra) : null,
        ]),
        ...(Array.isArray(children) ? children : [children]),
      ]);

      /** 读取冷库列表（全部来自后端真实状态）。 */
      const loadArchive = async (query = '') => {
        if (typeof memoryAction !== 'function' || !hostWritable) return null;
        try {
          const result = await memoryAction('archive', { action: 'list', query, limit: 50 });
          setArchiveData(result);
          return result;
        } catch (error) {
          setActionMsg({ text: format(t('actionFailed'), { error: String(error?.message ?? error) }), ok: false });
          return null;
        }
      };

      // 用普通赋值而不是 hook：这里在 workspaceOnly 提前返回之后，不能再注册 hook。
      archiveReloadRef.current = () => { void loadArchive(''); };

      const runAction = async (kind, payload) => {
        if (actionBusy) return;
        if (!allowed) {
          setActionMsg({ text: t('workspaceOnly'), ok: false });
          return;
        }
        if (!hostWritable) {
          setActionMsg({ text: t('hostReadOnly'), ok: false });
          return;
        }
        if (typeof memoryAction !== 'function') {
          setActionMsg({ text: format(t('actionFailed'), { error: t('filesUnavailable') }), ok: false });
          return;
        }
        setActionBusy(true);
        setActionMsg(null);
        try {
          const result = await memoryAction(kind, payload);
          if (kind === 'dream' && result?.skipped) {
            setActionMsg({ text: format(t('dreamRunSkipped'), { reason: result.reason ?? '—' }), ok: false });
            setConfirm(null);
            await refreshStatus();
            return;
          }
          if (result?.changed === false && kind !== 'history' && kind !== 'archive' && kind !== 'dream') {
            setActionMsg({ text: t('noChange'), ok: true });
            setConfirm(null);
            await refreshStatus();
            if (kind === 'core') await loadArchive('');
            return;
          }
          const text = kind === 'forget'
            ? format(t('deleteOk'), { id: payload.id })
            : kind === 'restore'
              ? format(t('restoreOk'), { id: payload.id })
              : kind === 'update'
                ? format(t('editOk'), { id: payload.id })
                : kind === 'state'
                  ? t('switchAuto')
                  : kind === 'revert'
                    ? format(t('revertOk'), { version: result?.version ?? payload.version })
                    : kind === 'core'
                      ? (payload.action === 'delete'
                        ? format(t('coreDeleted'), { id: payload.id ?? '' })
                        : payload.action === 'restore'
                          ? t('coreSaved')
                          : payload.action === 'update' && payload.pinned !== undefined
                            ? (payload.pinned ? t('corePin') : t('coreUnpin'))
                            : t('coreSaved'))
                      : kind === 'dream'
                        ? (payload.action === 'revert'
                          ? format(t('dreamRevertOk'), { runId: payload.runId })
                          : format(t('dreamRunOk'), { status: result?.run?.status ?? '—' }))
                        : kind === 'archive'
                          ? (payload.action === 'restore'
                            ? format(t('archiveRestored'), { id: payload.id })
                            : payload.action === 'demote'
                              ? format(t('archiveDemoted'), { id: payload.id })
                              : t('noChange'))
                          : format(t('rollbackOk'), { version: result?.version ?? payload.version });
          let finalText = text;
          if ((kind === 'archive' || kind === 'restore') && (result?.overflowArchived ?? 0) > 0) {
            finalText += 
              format(t('archiveOverflowNote'), { count: result.overflowArchived });
          }
          setActionMsg({ text: finalText, ok: true });
          setConfirm(null);
          await refreshStatus();
          if (kind === 'archive' || kind === 'forget' || kind === 'restore' || kind === 'core') {
            await loadArchive(kind === 'archive' && payload.action === 'list' ? (payload.query ?? '') : '');
          }
        } catch (error) {
          setActionMsg({ text: format(t('actionFailed'), { error: String(error?.message ?? error) }), ok: false });
        } finally {
          setActionBusy(false);
        }
      };

      const actionButton = (label, onClick, tone, disabled = false) => h('button', {
        type: 'button',
        onClick,
        disabled: actionBusy || !hostWritable || disabled,
        style: {
          background: 'transparent',
          color: tone === 'danger' ? COLORS.danger : COLORS.accent,
          border: `1px solid ${tone === 'danger' ? COLORS.danger : COLORS.border}`,
          borderRadius: 7,
          padding: '4px 10px',
          fontSize: 12,
          cursor: actionBusy || !hostWritable || disabled ? 'not-allowed' : 'pointer',
          opacity: actionBusy || !hostWritable || disabled ? 0.6 : 1,
          flex: '0 0 auto',
        },
      }, label);

      const startEdit = (entry) => {
        setActionMsg(null);
        setHistoryFor(null);
        setEditing({
          id: entry.id,
          content: entry.content ?? '',
          summary: entry.summary ?? '',
          tags: (entry.tags ?? []).join(', '),
          quote: entry.quote ?? '',
          reason: '',
        });
      };

      const openHistory = async (entry) => {
        setEditing(null);
        setActionMsg(null);
        if (typeof memoryAction !== 'function') return;
        setActionBusy(true);
        try {
          const result = await memoryAction('history', { id: entry.id });
          setHistoryFor({ id: entry.id, items: (result?.revisions ?? []).slice().reverse() });
        } catch (error) {
          setActionMsg({ text: format(t('actionFailed'), { error: String(error?.message ?? error) }), ok: false });
        } finally {
          setActionBusy(false);
        }
      };

      const openLongTermEditor = () => {
        if (!longTermWritable) {
          setActionMsg({ text: hostWritable ? t('longTermIndexError') : t('hostReadOnly'), ok: false });
          return;
        }
        setActionMsg(null);
        setLongTermDraft(data?.summaryText ?? '');
        setLongTermEditing(true);
      };

      const saveLongTerm = async () => {
        if (!longTermWritable || actionBusy) return;
        if (typeof memoryAction !== 'function') return;
        setActionBusy(true);
        setActionMsg(null);
        try {
          const result = await memoryAction('long-term', {
            action: 'update',
            text: longTermDraft,
            expectedHash: data?.summaryHash ?? '',
            protectChanged: true,
            reason: 'settings-long-term-edit',
          });
          setActionMsg({
            text: result?.changed === false ? t('noChange') : t('longTermSaved'),
            ok: true,
          });
          setLongTermEditing(false);
          await refreshStatus();
        } catch (error) {
          setActionMsg({ text: format(t('actionFailed'), { error: String(error?.message ?? error) }), ok: false });
        } finally {
          setActionBusy(false);
        }
      };

      const unlockLongTerm = async (id) => {
        if (!longTermWritable || actionBusy) return;
        if (typeof memoryAction !== 'function') return;
        setActionBusy(true);
        setActionMsg(null);
        try {
          await memoryAction('long-term', { action: 'unlock', id });
          setActionMsg({ text: t('longTermUnlock'), ok: true });
          await refreshStatus();
        } catch (error) {
          setActionMsg({ text: format(t('actionFailed'), { error: String(error?.message ?? error) }), ok: false });
        } finally {
          setActionBusy(false);
        }
      };

      const deleteLongTerm = async (id) => {
        if (!longTermWritable || actionBusy) return;
        if (typeof memoryAction !== 'function') return;
        setActionBusy(true);
        setActionMsg(null);
        try {
          await memoryAction('long-term', { action: 'forget', id, reason: 'user-delete-long-term' });
          setActionMsg({ text: t('longTermDeleted'), ok: true });
          setConfirm(null);
          await refreshStatus();
        } catch (error) {
          setActionMsg({ text: format(t('actionFailed'), { error: String(error?.message ?? error) }), ok: false });
        } finally {
          setActionBusy(false);
        }
      };

      const fieldStyle = {
        width: '100%',
        boxSizing: 'border-box',
        background: COLORS.surfaceAlt,
        border: `1px solid ${COLORS.border}`,
        borderRadius: 8,
        color: COLORS.text,
        padding: '6px 8px',
        fontSize: 12,
        fontFamily: 'inherit',
      };

      const editForm = (entry) => h('div', { key: `edit-${entry.id}`, style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 0 4px' } }, [
        h('textarea', {
          key: 'content',
          value: editing.content,
          rows: 4,
          placeholder: t('contentLabel'),
          style: { ...fieldStyle, resize: 'vertical' },
          onChange: (event) => setEditing((prev) => ({ ...prev, content: event.target.value })),
        }),
        h('div', { key: 'row1', style: { display: 'flex', gap: 8 } }, [
          h('input', {
            key: 'summary',
            value: editing.summary,
            placeholder: t('summaryLabel'),
            style: fieldStyle,
            onChange: (event) => setEditing((prev) => ({ ...prev, summary: event.target.value })),
          }),
          h('input', {
            key: 'tags',
            value: editing.tags,
            placeholder: t('tagsLabel'),
            style: fieldStyle,
            onChange: (event) => setEditing((prev) => ({ ...prev, tags: event.target.value })),
          }),
        ]),
        h('div', { key: 'row2', style: { display: 'flex', gap: 8 } }, [
          h('input', {
            key: 'quote',
            value: editing.quote,
            placeholder: t('quoteLabel'),
            style: fieldStyle,
            onChange: (event) => setEditing((prev) => ({ ...prev, quote: event.target.value })),
          }),
          h('input', {
            key: 'reason',
            value: editing.reason,
            placeholder: t('reasonLabel'),
            style: fieldStyle,
            onChange: (event) => setEditing((prev) => ({ ...prev, reason: event.target.value })),
          }),
        ]),
        h('div', { key: 'actions', style: { display: 'flex', gap: 8 } }, [
          actionButton(t('saveBtn'), () => {
            const payload = { ...editing };
            setEditing(null);
            void runAction('update', payload);
          }, 'normal'),
          actionButton(t('cancelBtn'), () => setEditing(null), 'normal'),
        ]),
      ]);

      const historyList = (entry) => {
        const items = historyFor?.items ?? [];
        return h('div', { key: `history-${entry.id}`, style: { padding: '8px 0 4px' } }, [
          h('div', { key: 'title', style: { color: COLORS.muted, fontSize: 12, marginBottom: 4 } }, `${t('historyTitle')}（${items.length}）`),
          items.length === 0
            ? h('div', { key: 'empty', style: { color: COLORS.faint, fontSize: 12 } }, t('noHistory'))
            : h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 4 } }, items.map((item) => h('div', {
              key: item.index,
              style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' },
            }, [
              h('div', { key: 'text', style: { color: COLORS.muted, fontSize: 11, lineHeight: 1.5 } },
                `${item.index}. ${displayTime(item.ts)} · ${(item.changed ?? []).join('/')} · ${item.reason || '—'}`),
              actionButton(t('revertBtn'), () => {
                setHistoryFor(null);
                void runAction('revert', { id: entry.id, version: item.version ?? item.index });
              }, 'normal'),
            ]))),
        ]);
      };

      const entryRow = (entry, kind) => {
        const isConfirming = confirm && confirm.kind === kind && confirm.id === entry.id;
        const isEditing = editing?.id === entry.id;
        const isHistory = historyFor?.id === entry.id;
        const buttons = isConfirming
          ? [
            actionButton(kind === 'deleted' ? t('confirmDelete') : t('confirmRollback'), () => {
              if (kind === 'active') void runAction('forget', { id: entry.id, reason: '' });
              else if (kind === 'deleted') void runAction('restore', { id: entry.id });
              else void runAction('rollback', { version: entry.version });
            }, kind === 'active' ? 'danger' : 'normal'),
            actionButton(t('cancelBtn'), () => setConfirm(null), 'normal'),
          ]
          : [
            kind === 'active' ? actionButton(t('editBtn'), () => startEdit(entry), 'normal') : null,
            kind === 'active' ? actionButton(t('historyBtn'), () => { void openHistory(entry); }, 'normal') : null,
            kind === 'active' ? actionButton(t('archiveDemoteBtn'), () => { void runAction('archive', { action: 'demote', id: entry.id }); }, 'normal') : null,
            actionButton(
              kind === 'active' ? t('deleteBtn') : (kind === 'deleted' ? t('restoreBtn') : t('rollbackBtn')),
              () => {
                if (kind === 'active' || kind === 'versions') setConfirm({ kind, id: entry.id });
                else void runAction('restore', { id: entry.id });
              },
              kind === 'active' ? 'danger' : 'normal',
            ),
          ].filter(Boolean);

        const row = h('div', {
          key: `${kind}-${entry.id}-row`,
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 12,
            padding: '8px 0',
            borderBottom: `1px solid ${COLORS.border}`,
          },
        }, [
          h('div', { key: 'body', style: { minWidth: 0 } }, [
            h('div', {
              key: 'id',
              style: { color: COLORS.text, fontSize: 12, fontFamily: 'var(--dsw-alias-font-mono, ui-monospace, monospace)' },
            }, `${entry.label ?? `${entry.id} · ${displayTime(entry.createdAt)}`}`),
            h('div', { key: 'summary', style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.5, marginTop: 2 } },
              entry.summary || '（无概述）'),
            kind === 'deleted' && entry.deleteReason
              ? h('div', { key: 'reason', style: { color: COLORS.faint, fontSize: 11, marginTop: 2 } },
                `${t('deleteReason')}: ${entry.deleteReason}`)
              : null,
            entry.trace
              ? h('div', { key: 'trace', style: { color: COLORS.faint, fontSize: 11, marginTop: 2 } },
                `${t('traceLabel')}: ${entry.trace}`)
              : null,
            kind === 'active' && entry.activity
              ? h('div', { key: 'activity', style: { color: COLORS.faint, fontSize: 11, marginTop: 2 } },
                format(t('activityLabel'), {
                  score: Math.round(entry.activity.score),
                  hits: entry.activity.hits,
                  ago: agoLabel(entry.activity.lastActiveAt),
                }))
              : null,
          ]),
          h('div', { key: 'actions', style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' } }, buttons),
        ]);

        const extras = [];
        if (isEditing) extras.push(editForm(entry));
        if (isHistory) extras.push(historyList(entry));
        if (extras.length === 0) return row;
        return h('div', { key: `${kind}-${entry.id}`, style: { display: 'flex', flexDirection: 'column' } }, [row, ...extras]);
      };

      const emptyLine = (text) => h('div', { style: { color: COLORS.faint, fontSize: 12, padding: '6px 0' } }, text);

      const entriesContent = (!data ? null : h('div', { key: 'entries-body', style: { display: 'flex', flexDirection: 'column', gap: 14 } }, [
        h('div', { key: 'active' }, [
          h('div', { key: 'label-row', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 2 } }, [
            h('div', { key: 'label', style: { color: COLORS.muted, fontSize: 12 } }, `${t('activeList')}（${activeEntries.length}）`),
            h('div', { key: 'sort', style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
              h('span', { key: 'text', style: { color: COLORS.faint, fontSize: 11 } }, t('sortLabel')),
              actionButton(t('sortActivity'), () => setSortMode('activity'), sortMode === 'activity' ? 'normal' : 'normal', false),
              actionButton(t('sortTime'), () => setSortMode('time'), 'normal', false),
            ]),
          ]),
          sortedActive.length === 0 ? emptyLine(t('noEntries')) : h('div', null, sortedActive.map((entry) => entryRow(entry, 'active'))),
          h('div', { key: 'hit-mode', style: { color: COLORS.faint, fontSize: 11, marginTop: 6, lineHeight: 1.5 } },
            data?.activity?.mode === 'enforce' ? t('hitEnforceNote') : t('hitObserveNote')),
        ]),
        h('div', { key: 'deleted' }, [
          h('div', { key: 'label', style: { color: COLORS.muted, fontSize: 12, marginBottom: 2 } }, `${t('deletedList')}（${deletedEntries.length}）`),
          deletedEntries.length === 0 ? emptyLine(t('noDeleted')) : h('div', null, deletedEntries.map((entry) => entryRow(entry, 'deleted'))),
        ]),
        h('div', { key: 'versions' }, [
          h('div', { key: 'label', style: { color: COLORS.muted, fontSize: 12, marginBottom: 2 } }, `${t('versionsTitle')}（${versionNames.length}）`),
          versionNames.length === 0
            ? emptyLine(t('noVersions'))
            : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 4 } },
              versionNames.slice().reverse().map((name) => {
                const version = name.replace(/\.md$/i, '');
                const entry = { id: `v-${version}`, version, label: `${version} 版`, summary: '', deleteReason: '' };
                return entryRow(entry, 'versions');
              })),
        ]),
        actionMsg
          ? h('div', {
            key: 'msg',
            style: { color: actionMsg.ok ? COLORS.success : COLORS.danger, fontSize: 12 },
          }, actionMsg.text)
          : null,
      ]));

      const longTermLocks = data?.longTermLocks ?? [];
      const longTermContent = !data ? null : h('section', {
        key: 'long-term',
        style: { background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 12, padding: 16 },
      }, [
        h('div', { key: 'head', style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, marginBottom: 8 } }, [
          h('div', { key: 'copy' }, [
            h('h3', { key: 'title', style: { margin: 0, fontSize: 15, fontWeight: 600 } }, t('longTermTitle')),
            h('div', { key: 'hint', style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.5, marginTop: 3 } }, t('longTermHint')),
          ]),
          longTermEditing
            ? null
            : actionButton(t('longTermEdit'), openLongTermEditor, 'normal', !longTermWritable),
        ]),
        data.longTerm?.indexOk === false
          ? h('div', { key: 'index-error', style: { color: COLORS.danger, fontSize: 12, lineHeight: 1.5, marginBottom: 8 } }, t('longTermIndexError'))
          : null,
        status.status === 'ready' && data.hostAuth === 'unavailable'
          ? h('div', { key: 'host-readonly', style: { color: COLORS.danger, fontSize: 12, lineHeight: 1.5, marginBottom: 8 } }, t('hostReadOnly'))
          : null,
        longTermEditing
          ? h('div', { key: 'editor', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
            h('textarea', {
              key: 'text',
              value: longTermDraft,
              rows: 16,
              style: {
                ...fieldStyle,
                resize: 'vertical',
                minHeight: 220,
                lineHeight: 1.6,
                fontFamily: 'var(--dsw-alias-font-mono, ui-monospace, monospace)',
              },
              onChange: (event) => setLongTermDraft(event.target.value),
            }),
            h('div', { key: 'actions', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
              actionButton(t('longTermSave'), () => void saveLongTerm(), 'normal', !longTermWritable),
              actionButton(t('longTermCancel'), () => setLongTermEditing(false), 'normal'),
              actionMsg ? h('span', { key: 'msg', style: { color: actionMsg.ok ? COLORS.success : COLORS.danger, fontSize: 12 } }, actionMsg.text) : null,
            ]),
          ])
          : h('pre', {
            key: 'preview',
            style: {
              margin: 0,
              maxHeight: 260,
              overflow: 'auto',
              background: COLORS.surfaceAlt,
              border: `1px solid ${COLORS.border}`,
              borderRadius: 8,
              padding: '10px 12px',
              color: COLORS.text,
              fontSize: 11,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              fontFamily: 'inherit',
            },
          }, data.summaryText || t('longTermEmpty')),
        longTermLocks.length > 0
          ? h('div', { key: 'locks', style: { marginTop: 12 } }, [
            h('div', { key: 'label', style: { color: COLORS.muted, fontSize: 12, marginBottom: 6 } },
              `${t('longTermLocked')} ${longTermLocks.length}`),
            h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              longTermLocks.map((lock) => {
                const isConfirming = confirm?.kind === 'long-term' && confirm.id === lock.id;
                return h('div', {
                  key: lock.id,
                  style: {
                    border: `1px solid ${COLORS.border}`,
                    borderRadius: 8,
                    padding: '8px 10px',
                    background: COLORS.surfaceAlt,
                  },
                }, [
                  h('div', { key: 'text', style: { color: COLORS.text, fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap' } },
                    lock.content.length > 180 ? `${lock.content.slice(0, 180)}…` : lock.content),
                  h('div', { key: 'actions', style: { display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' } }, [
                    actionButton(t('longTermUnlock'), () => void unlockLongTerm(lock.id), 'normal', !longTermWritable),
                    isConfirming
                      ? actionButton(t('longTermConfirmDelete'), () => void deleteLongTerm(lock.id), 'danger', !longTermWritable)
                      : actionButton(t('longTermDelete'), () => setConfirm({ kind: 'long-term', id: lock.id }), 'danger', !longTermWritable),
                    isConfirming ? actionButton(t('cancelBtn'), () => setConfirm(null), 'normal') : null,
                  ]),
                ]);
              })),
          ])
          : null,
        data.longTermForgottenList?.length > 0
          ? h('div', { key: 'forgotten', style: { color: COLORS.faint, fontSize: 11, marginTop: 10 } },
            format(t('longTermForgotten'), { count: data.longTermForgottenList.length }))
          : null,
        actionMsg && !longTermEditing
          ? h('div', { key: 'msg', style: { color: actionMsg.ok ? COLORS.success : COLORS.danger, fontSize: 12, marginTop: 8 } }, actionMsg.text)
          : null,
      ]);

      /* ---------- v2.0：记忆总览 ---------- */
      const overviewSection = !data ? null : section('overview', t('overviewTitle'), t('overviewHint'), [
        h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 } }, [
          h(Metric, { key: 'short', label: t('layerShort'), value: activeEntries.length, suffix: `/ ${limits.maxActiveMemories}` }),
          h(Metric, { key: 'archive', label: t('layerArchive'), value: archiveSummary.total, suffix: `· ${archiveSummary.bytes ?? 0} B` }),
          h(Metric, { key: 'long', label: t('layerLong'), value: data.summaryBytes ?? 0, suffix: 'B' }),
          h(Metric, { key: 'core', label: t('layerCore'), value: coreItems.length, suffix: `/ ${limits.coreMaxItems}` }),
          h(Metric, { key: 'hits', label: t('layerHits'), value: usageStats?.todayHits ?? 0, suffix: `· ${usageStats?.totalHits ?? 0}` }),
          h(Metric, {
            key: 'dream',
            label: t('dreamLastRun'),
            value: dreaming?.lastRun?.finishedAt ? displayTime(dreaming.lastRun.finishedAt).slice(11) : t('never'),
          }),
        ]),
        h('div', { key: 'dream-line', style: { color: COLORS.muted, fontSize: 12, marginTop: 10, lineHeight: 1.6 } },
          format(t('dreamStatusLine'), {
            status: dreaming?.due?.due ? t('dreamDue') : t('dreamIdle'),
            core: coreItems.length,
          })),
        h('div', { key: 'hit-reasons', style: { color: COLORS.faint, fontSize: 11, marginTop: 2, lineHeight: 1.5 } },
          format(t('hitReasons'), {
            assistant: usageStats?.reasons?.assistant ?? 0,
            user: usageStats?.reasons?.user ?? 0,
            both: usageStats?.reasons?.both ?? 0,
          })),
      ]);

      /* ---------- v2.0：浮动核心记忆 ---------- */
      const coreEditorForm = () => {
        if (!coreEditing) return null;
        return h('div', { key: 'core-editor', style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 0 4px' } }, [
          h('div', { key: 'head', style: { color: COLORS.muted, fontSize: 12 } },
            coreEditing.isNew ? t('coreNewTitle') : t('coreEditTitle')),
          h('input', {
            key: 'title',
            value: coreEditing.title,
            placeholder: t('coreTitleLabel'),
            style: fieldStyle,
            onChange: (event) => setCoreEditing((prev) => ({ ...prev, title: event.target.value })),
          }),
          h('textarea', {
            key: 'body',
            value: coreEditing.body,
            rows: 4,
            placeholder: t('coreBodyLabel'),
            style: { ...fieldStyle, resize: 'vertical' },
            onChange: (event) => setCoreEditing((prev) => ({ ...prev, body: event.target.value })),
          }),
          h('input', {
            key: 'sources',
            value: coreEditing.sources,
            placeholder: t('coreSourcesLabel'),
            style: fieldStyle,
            onChange: (event) => setCoreEditing((prev) => ({ ...prev, sources: event.target.value })),
          }),
          h('div', { key: 'actions', style: { display: 'flex', gap: 8 } }, [
            actionButton(t('coreSave'), () => {
              const payload = coreEditing.isNew
                ? { action: 'add', title: coreEditing.title, body: coreEditing.body, sources: coreEditing.sources }
                : { action: 'update', id: coreEditing.id, title: coreEditing.title, body: coreEditing.body, sources: coreEditing.sources };
              setCoreEditing(null);
              void runAction('core', payload);
            }, 'normal'),
            actionButton(t('cancelBtn'), () => setCoreEditing(null), 'normal'),
          ]),
        ]);
      };

      const coreHistoryList = (item) => {
        const records = coreHistoryFor?.items ?? [];
        return h('div', { key: `core-history-${item.id}`, style: { padding: '8px 0 4px' } }, [
          h('div', { key: 'title', style: { color: COLORS.muted, fontSize: 12, marginBottom: 4 } }, `${t('coreHistoryTitle')}（${records.length}）`),
          records.length === 0
            ? h('div', { key: 'empty', style: { color: COLORS.faint, fontSize: 12 } }, t('coreHistoryEmpty'))
            : h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 4 } }, records.map((record) => h('div', {
              key: record.seq,
              style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' },
            }, [
              h('div', { key: 'text', style: { color: COLORS.muted, fontSize: 11, lineHeight: 1.5 } },
                `${record.seq}. ${displayTime(record.ts)} · ${record.op} · ${record.reason || '—'}`),
              record.previous
                ? actionButton(t('coreRestoreBtn'), () => {
                  setCoreHistoryFor(null);
                  void runAction('core', { action: 'restore', id: item.id, seq: record.seq });
                }, 'normal')
                : null,
            ]))),
        ]);
      };

      const coreRow = (item) => {
        const isEditing = coreEditing?.id === item.id;
        const isHistory = coreHistoryFor?.id === item.id;
        const isConfirming = confirm?.kind === 'core' && confirm.id === item.id;
        const row = h('div', {
          key: `core-${item.id}`,
          style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 0', borderBottom: `1px solid ${COLORS.border}` },
        }, [
          h('div', { key: 'top', style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 } }, [
            h('div', { key: 'copy', style: { minWidth: 0 } }, [
              h('div', { key: 'title', style: { color: COLORS.text, fontSize: 13, fontWeight: 600 } },
                `${item.title || t('coreNewTitle')}${item.pinned ? ` · ${t('corePinned')}` : ''}`),
              h('div', { key: 'body', style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.6, marginTop: 3, whiteSpace: 'pre-wrap' } }, item.body),
              h('div', { key: 'meta', style: { color: COLORS.faint, fontSize: 11, marginTop: 3 } },
                `${t('coreSources')}: ${(item.sources ?? []).join(', ') || '—'} · ${format(t('coreSourceCount'), { count: (item.sources ?? []).length })}${item.updatedAt ? ` · ${displayTime(item.updatedAt)}` : ''}`),
            ]),
            h('div', { key: 'actions', style: { display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' } }, [
              actionButton(t('editBtn'), () => {
                setCoreHistoryFor(null);
                setCoreEditing({ id: item.id, title: item.title, body: item.body, sources: (item.sources ?? []).join(', '), isNew: false });
              }, 'normal'),
              actionButton(item.pinned ? t('coreUnpin') : t('corePin'), () => {
                void runAction('core', { action: 'update', id: item.id, pinned: !item.pinned });
              }, 'normal'),
              actionButton(t('coreHistoryBtn'), () => {
                setCoreEditing(null);
                void (async () => {
                  if (typeof memoryAction !== 'function') return;
                  try {
                    const result = await memoryAction('core', { action: 'history', id: item.id });
                    setCoreHistoryFor({ id: item.id, items: (result?.history ?? []).slice().reverse() });
                  } catch (error) {
                    setActionMsg({ text: format(t('actionFailed'), { error: String(error?.message ?? error) }), ok: false });
                  }
                })();
              }, 'normal'),
              isConfirming
                ? actionButton(t('coreConfirmDelete'), () => {
                  void runAction('core', { action: 'delete', id: item.id });
                }, 'danger')
                : actionButton(t('coreDelete'), () => setConfirm({ kind: 'core', id: item.id }), 'danger'),
              isConfirming ? actionButton(t('cancelBtn'), () => setConfirm(null), 'normal') : null,
            ].filter(Boolean)),
          ]),
        ]);
        const extras = [];
        if (isEditing) extras.push(coreEditorForm());
        if (isHistory) extras.push(coreHistoryList(item));
        if (extras.length === 0) return row;
        return h('div', { key: `core-wrap-${item.id}` }, [row, ...extras]);
      };

      const coreSection = !data ? null : section('core', t('coreTitle'), format(t('coreHint'), { max: limits.coreMaxItems }), [
        h('div', { key: 'meta', style: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 } }, [
          h('span', { key: 'count', style: { color: COLORS.muted, fontSize: 12 } },
            `${coreItems.length} / ${limits.coreMaxItems}`),
          h('span', { key: 'budget', style: { color: COLORS.faint, fontSize: 11 } },
            format(t('coreBudget'), { bytes: coreStats?.bytes ?? 0, max: limits.coreMaxBytes > 0 ? limits.coreMaxBytes : t('unlimited') })),
          coreStats?.pinned ? h('span', { key: 'pinned', style: { color: COLORS.faint, fontSize: 11 } }, `${t('corePinned')} ${coreStats.pinned}`) : null,
          h('span', { key: 'note', style: { color: COLORS.faint, fontSize: 11 } }, t('corePinnedNote')),
        ]),
        coreItems.length === 0 ? emptyLine(t('coreEmpty')) : h('div', null, coreItems.map(coreRow)),
        coreEditing?.isNew ? coreEditorForm() : null,
      ], [
        actionButton(t('coreAddBtn'), () => {
          setCoreHistoryFor(null);
          setCoreEditing({ id: '', title: '', body: '', sources: '', isNew: true });
        }, 'normal'),
      ]);

      /* ---------- v2.0：冷库 Archive ---------- */
      const archiveItems = archiveData?.items ?? [];
      const archiveSection = !data ? null : section('archive', t('archiveTitle'), t('archiveHint'), [
        h('div', { key: 'search', style: { display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' } }, [
          h('input', {
            key: 'input',
            value: archiveQuery,
            placeholder: t('archiveSearchPlaceholder'),
            style: { ...fieldStyle, flex: '1 1 220px', minWidth: 160 },
            onChange: (event) => setArchiveQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') void loadArchive(archiveQuery);
            },
          }),
          h('button', {
            key: 'go',
            type: 'button',
            disabled: actionBusy || !hostWritable,
            onClick: () => void loadArchive(archiveQuery),
            style: { background: COLORS.accent, color: '#fff', border: 'none', borderRadius: 8, padding: '7px 14px', fontSize: 12, cursor: 'pointer' },
          }, t('archiveSearchBtn')),
          actionButton(t('archiveClear'), () => { setArchiveQuery(''); void loadArchive(''); }, 'normal'),
        ]),
        h('div', { key: 'total', style: { color: COLORS.muted, fontSize: 12, marginBottom: 6 } },
          format(t('archiveTotal'), { count: archiveData?.total ?? archiveSummary.total ?? 0, bytes: archiveSummary.bytes ?? 0 })),
        hostWritable ? null : h('div', { key: 'nohost', style: { color: COLORS.faint, fontSize: 11, marginBottom: 6 } }, t('archiveNoHost')),
        archiveItems.length === 0
          ? emptyLine(archiveQuery ? t('archiveSearchEmpty') : t('archiveEmpty'))
          : h('div', null, archiveItems.map((entry) => h('div', {
            key: `archive-${entry.id}`,
            style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: `1px solid ${COLORS.border}` },
          }, [
            h('div', { key: 'body', style: { minWidth: 0 } }, [
              h('div', { key: 'id', style: { color: COLORS.text, fontSize: 12, fontFamily: 'var(--dsw-alias-font-mono, ui-monospace, monospace)' } },
                `${entry.id} · ${displayTime(entry.createdAt)}`),
              h('div', { key: 'summary', style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.5, marginTop: 2 } }, entry.summary || '—'),
              h('div', { key: 'archived', style: { color: COLORS.faint, fontSize: 11, marginTop: 2 } },
                `${entry.archivedAt ? `${entry.archivedAt}${entry.archiveReason ? ` · ${entry.archiveReason}` : ''}` : ''}`),
            ]),
            h('div', { key: 'actions' }, [
              actionButton(t('archiveRestoreBtn'), () => { void runAction('archive', { action: 'restore', id: entry.id }); }, 'normal'),
            ]),
          ]))),
      ]);

      /* ---------- v2.0：Dreaming ---------- */
      const dreamRuns = dreaming?.runs ?? [];
      const dreamingSection = !data ? null : section('dream', t('dreamTitle'), t('dreamHint'), [
        h('div', { key: 'status', style: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } }, [
          h('span', { key: 'due', style: { color: dreaming?.due?.due ? COLORS.success : COLORS.muted, fontSize: 12 } },
            dreaming?.due?.due ? t('dreamDue') : t('dreamIdle')),
          h('span', { key: 'reason', style: { color: COLORS.faint, fontSize: 11 } }, dreaming?.due?.reason ?? ''),
          h('span', { key: 'runs', style: { color: COLORS.faint, fontSize: 11 } },
            `${t('dreamLastRun')}: ${dreaming?.lastRun?.finishedAt ? displayTime(dreaming.lastRun.finishedAt) : t('never')}`),
        ]),
        h('div', { key: 'actions', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 } }, [
          h('label', { key: 'force', style: { display: 'flex', gap: 6, alignItems: 'center', color: COLORS.muted, fontSize: 12 } }, [
            h('input', {
              key: 'box',
              type: 'checkbox',
              checked: dreamForce,
              onChange: (event) => setDreamForce(event.target.checked),
            }),
            t('dreamForce'),
          ]),
          actionButton(t('dreamRun'), () => { void runAction('dream', { action: 'run', force: dreamForce }); }, 'normal'),
        ]),
        h('div', { key: 'runs-title', style: { color: COLORS.muted, fontSize: 12, margin: '6px 0 4px' } }, t('dreamRuns')),
        dreamRuns.length === 0
          ? emptyLine(t('dreamNoRuns'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, dreamRuns.map((run) => {
            const isConfirming = confirm?.kind === 'dream' && confirm.id === run.runId;
            return h('div', {
              key: run.runId,
              style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, padding: '6px 0', borderBottom: `1px solid ${COLORS.border}` },
            }, [
              h('div', { key: 'text', style: { minWidth: 0 } }, [
                h('div', { key: 'head', style: { color: COLORS.text, fontSize: 12 } },
                  `${displayTime(run.finishedAt || run.startedAt)} · ${run.status} · ${format(t('dreamOps'), { add: run.add ?? 0, update: run.update ?? 0, remove: run.remove ?? 0 })} · ${t('dreamReasonLabel')} ${run.reason || '—'}`),
                run.errors?.length
                  ? h('div', { key: 'err', style: { color: COLORS.danger, fontSize: 11, marginTop: 2 } }, `${t('dreamErrors')}: ${run.errors.join('; ')}`)
                  : null,
              ]),
              run.snapshotDir
                ? (isConfirming
                  ? h('div', { key: 'confirm', style: { display: 'flex', gap: 6 } }, [
                    actionButton(t('dreamConfirmRevert'), () => { void runAction('dream', { action: 'revert', runId: run.runId }); }, 'danger'),
                    actionButton(t('cancelBtn'), () => setConfirm(null), 'normal'),
                  ])
                  : actionButton(t('dreamRevert'), () => setConfirm({ kind: 'dream', id: run.runId }), 'normal'))
                : null,
            ]);
          })),
        actionMsg ? h('div', { key: 'msg', style: { color: actionMsg.ok ? COLORS.success : COLORS.danger, fontSize: 12, marginTop: 8 } }, actionMsg.text) : null,
      ]);

      const renderFieldControl = (field) => {
        let control;
        if (field.kind === 'boolean') {
          control = h(Toggle, {
            checked: Boolean(readValue(field.key)),
            disabled: !snapshot.writable || busy,
            label: t(field.label),
            onChange: (checked) => setDraft((previous) => ({ ...previous, [field.key]: checked })),
          });
        } else if (field.kind === 'select') {
          const current = readValue(field.key) ?? field.options[0].value;
          control = h('select', {
            value: String(current),
            disabled: !snapshot.writable || busy,
            'aria-label': t(field.label),
            onChange: (event) => setDraft((previous) => ({ ...previous, [field.key]: event.target.value })),
            style: {
              width: 200,
              boxSizing: 'border-box',
              background: COLORS.surfaceAlt,
              border: `1px solid ${errors[field.key] ? COLORS.danger : COLORS.border}`,
              borderRadius: 8,
              color: COLORS.text,
              padding: '8px 10px',
              fontSize: 13,
            },
          }, field.options.map((option) => h('option', { key: option.value, value: option.value }, t(option.label))));
        } else if (field.kind === 'text') {
          control = h('input', {
            type: 'text',
            value: String(readValue(field.key) ?? ''),
            disabled: !snapshot.writable || busy,
            'aria-label': t(field.label),
            onChange: (event) => setDraft((previous) => ({ ...previous, [field.key]: event.target.value })),
            style: {
              width: 360,
              maxWidth: '100%',
              boxSizing: 'border-box',
              background: COLORS.surfaceAlt,
              border: `1px solid ${errors[field.key] ? COLORS.danger : COLORS.border}`,
              borderRadius: 8,
              color: COLORS.text,
              padding: '8px 10px',
              fontSize: 13,
            },
          });
        } else {
          control = h('input', {
            type: 'number',
            min: field.min,
            max: field.max,
            step: field.kind === 'float' ? 0.01 : 1,
            value: readNumber(field.key),
            disabled: !snapshot.writable || busy,
            'aria-label': t(field.label),
            onChange: (event) => setDraft((previous) => ({ ...previous, [field.key]: event.target.value })),
            style: {
              width: 150,
              boxSizing: 'border-box',
              background: COLORS.surfaceAlt,
              border: `1px solid ${errors[field.key] ? COLORS.danger : COLORS.border}`,
              borderRadius: 8,
              color: COLORS.text,
              padding: '8px 10px',
              fontSize: 13,
              textAlign: 'right',
            },
          });
        }
        return h(FieldRow, {
          key: field.key,
          label: t(field.label),
          hint: t(field.hint),
          error: errors[field.key],
        }, control);
      };

      const renderConfigGroup = (groupKey) => {
        if (snapshot.status === 'loading') return h('div', { key: `config-loading-${groupKey}`, style: { color: COLORS.muted, fontSize: 13 } }, t('loading'));
        if (snapshot.status === 'unavailable') return h('div', { key: `config-unavailable-${groupKey}`, style: { color: COLORS.muted, fontSize: 13 } }, t('unavailable'));
        const defs = FIELD_DEFS.filter((field) => field.group === groupKey);
        if (defs.length === 0) return null;
        const titleKeys = {
          management: 'configTitle', retrieval: 'groupRetrieval', embedding: 'groupEmbedding', assisted: 'groupAssisted',
          organize: 'groupOrganize', history: 'groupHistory', advanced: 'groupAdvanced',
        };
        return h('details', {
          key: `config-group-${groupKey}`,
          style: { marginTop: 8, border: `1px solid ${COLORS.border}`, borderRadius: 8, padding: '8px 12px', background: COLORS.surfaceAlt },
        }, [
          h('summary', { key: 'summary', style: { cursor: 'pointer', fontWeight: 600, fontSize: 13, color: COLORS.text } }, t(titleKeys[groupKey] ?? 'configTitle')),
          h('div', { key: 'body', style: { display: 'flex', flexDirection: 'column', gap: 2, marginTop: 8 } }, [
          !snapshot.writable ? h('div', { key: 'ro', style: { color: COLORS.danger, fontSize: 12, marginBottom: 8 } }, t('readOnly')) : null,
          ...defs.map(renderFieldControl),
          h('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 14, flexWrap: 'wrap' } }, [
            h('button', {
              key: 'save',
              type: 'button',
              onClick: save,
              disabled: !snapshot.writable || busy,
              style: {
                background: COLORS.accent,
                color: '#fff',
                border: 'none',
                borderRadius: 8,
                padding: '8px 16px',
                fontSize: 13,
                fontWeight: 600,
                cursor: !snapshot.writable || busy ? 'not-allowed' : 'pointer',
                opacity: !snapshot.writable || busy ? 0.6 : 1,
              },
            }, busy ? t('saving') : t('save')),
            h('button', {
              key: 'reset',
              type: 'button',
              onClick: () => { void resetGroup(groupKey); },
              disabled: !snapshot.writable || busy,
              style: {
                background: 'transparent',
                color: COLORS.text,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 8,
                padding: '8px 14px',
                fontSize: 13,
                cursor: !snapshot.writable || busy ? 'not-allowed' : 'pointer',
                opacity: !snapshot.writable || busy ? 0.6 : 1,
              },
            }, t('reset')),
            message ? h('span', { key: 'msg', style: { color: message === t('saved') ? COLORS.success : COLORS.muted, fontSize: 12 } }, message) : null,
          ]),
          ]),
        ]);
      };

      const kvLine = (key, label, value) => h('div', {
        key,
        style: { display: 'flex', gap: 10, alignItems: 'flex-start', color: COLORS.muted, fontSize: 12, lineHeight: 1.5, padding: '2px 0' },
      }, [
        h('span', { key: 'label', style: { color: COLORS.faint, minWidth: 120, flexShrink: 0 } }, label),
        h('span', { key: 'value', style: { color: COLORS.text, wordBreak: 'break-word', minWidth: 0 } }, String(value ?? '—')),
      ]);

      const groupHeading = (key, titleKey, hintKey) => h('div', { key, style: { paddingTop: 6 } }, [
        h('h2', { key: 'title', style: { margin: 0, fontSize: 17, fontWeight: 650 } }, t(titleKey)),
        hintKey ? h('div', { key: 'hint', style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.5, marginTop: 3 } }, t(hintKey)) : null,
      ]);

      const assistedInfo = data?.assisted ?? null;
      const embeddingInfo = data?.embedding ?? null;
      const assistedHealth = assistedInfo?.health ?? null;
      const assistedStats = assistedHealth?.stats ?? {};
      const retrievalStatusSection = section('retrieval-status', t('retrievalStatusTitle'), t('retrievalStatusHint'), [
        h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 } }, [
          h(Metric, { key: 'assisted', label: t('assistedEnabled'), value: assistedInfo?.enabled ? t('yesLabel') : t('noLabel') }),
          h(Metric, { key: 'shadow', label: t('assistedShadow'), value: assistedInfo?.shadow ? t('yesLabel') : t('noLabel') }),
          h(Metric, { key: 'mode', label: t('assistedTriggerMode'), value: assistedInfo?.triggerMode ?? '—' }),
          h(Metric, { key: 'calls', label: t('assistedCalls'), value: assistedStats.called ?? 0 }),
          h(Metric, { key: 'fallback', label: t('assistedFallback'), value: assistedStats.fallbackLocal ?? 0 }),
          h(Metric, { key: 'breaker', label: t('circuitBreaker'), value: assistedHealth?.breakerOpen ? t('openLabel') : t('closedLabel') }),
        ]),
        kvLine('assisted-route', t('routeLabel'), `${assistedInfo?.provider?.provider ?? '—'} / ${assistedInfo?.provider?.model ?? assistedInfo?.model ?? '—'} / ${assistedInfo?.provider?.reasoningEffort ?? assistedInfo?.reasoningEffort ?? '—'}`),
        kvLine('assisted-stat-detail', t('assistedStats'), `succeeded=${assistedStats.succeeded ?? 0} · empty=${assistedStats.empty ?? 0} · timeout=${assistedStats.timeout ?? 0} · aborted=${assistedStats.aborted ?? 0} · invalid=${assistedStats.invalidOutput ?? 0} · busy=${assistedStats.skippedBusy ?? 0} · inFlight=${assistedHealth?.inFlight ?? 0}`),
        kvLine('embedding-status', t('embeddingStatusTitle'), `${embeddingInfo?.enabled ? t('enabledLabel') : t('disabledLabel')} · index=${embeddingInfo?.index?.ok ? t('readyLabel') : (embeddingInfo?.index?.reason ?? '—')} · entries=${embeddingInfo?.index?.entries ?? 0} · chunks=${embeddingInfo?.index?.chunks ?? 0} · worker=${embeddingInfo?.pid ?? '—'} · failures=${embeddingInfo?.failures ?? 0}`),
      ]);

      const organizeStatusSection = section('organize-status', t('autoStatusTitle'), t('autoStatusHint'), [
        h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 } }, [
          h(Metric, { key: 'curator-pending', label: t('curatorPendingLabel'), value: data?.curator?.pendingTurns ?? '—' }),
          h(Metric, { key: 'baseline', label: t('baselineSkippedLabel'), value: data?.curator?.baselineSkipped ?? '—' }),
          h(Metric, { key: 'deep-pending', label: t('deepPendingLabel'), value: data?.deep?.pendingTurns ?? 0 }),
          h(Metric, { key: 'deep-tasks', label: t('deepTasksLabel'), value: data?.deep?.tasks?.unfinished ?? 0 }),
          h(Metric, { key: 'memoir', label: t('memoirTotalLabel'), value: data?.memoir?.total ?? 0 }),
          h(Metric, { key: 'taxonomy', label: t('taxonomyCoveredLabel'), value: `${Object.values(data?.taxonomy?.counts ?? {}).filter((n) => n > 0).length ?? 0}/${Object.keys(data?.taxonomy?.counts ?? {}).length ?? 0}` }),
        ]),
        kvLine('curator-last', t('curatorLastRunLabel'), data?.curator?.lastRun ? `${data.curator.lastRun.status ?? '-'} · sessions=${data.curator.lastRun.sessions ?? '-'} · turns=${data.curator.lastRun.turns ?? '-'} · failed=${data.curator.lastRun.failed ?? 0}` : '—'),
        kvLine('deep-last', t('deepLastRunLabel'), data?.deep?.lastRuns?.[0] ? `${data.deep.lastRuns[0].reason ?? '-'} · sessions=${data.deep.lastRuns[0].sessions ?? '-'} · turns=${data.deep.lastRuns[0].turns ?? '-'} · errors=${(data.deep.lastRuns[0].errors ?? []).length}` : '—'),
        kvLine('memoir-detail', t('memoirDetailLabel'), `total=${data?.memoir?.total ?? 0} · active=${data?.memoir?.active ?? 0} · archived=${data?.memoir?.archived ?? 0} · linked=${data?.memoir?.linked ?? 0}`),
      ]);

      const historyInfo = data?.history ?? {};
      const rebuildInfo = historyInfo.rebuild ?? {};
      const rebuildStatus = rebuildInfo.status ?? null;
      const rebuildCoverage = rebuildStatus?.coverage ?? {};
      const rebuildUsage = rebuildStatus?.usage ?? {};
      const historySection = section('history-rebuild', t('historyTitle'), t('historyHint'), [
        h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 } }, [
          h(Metric, { key: 'roots', label: t('historyRootSessions'), value: historyInfo.rootSessions ?? '—' }),
          h(Metric, { key: 'curator-pending', label: t('curatorPendingLabel'), value: historyInfo.curatorPendingTurns ?? '—' }),
          h(Metric, { key: 'baseline', label: t('baselineSkippedLabel'), value: historyInfo.curatorBaselineSkipped ?? '—' }),
          h(Metric, { key: 'deep-pending', label: t('deepPendingLabel'), value: historyInfo.deepPendingTurns ?? 0 }),
        ]),
        kvLine('rebuild-dir', t('rebuildDirLabel'), rebuildInfo.configured ? rebuildInfo.dir : t('notConfiguredLabel')),
        kvLine('rebuild-state', t('rebuildStageLabel'), rebuildInfo.available ? `${rebuildStatus?.status ?? '-'} · ${rebuildStatus?.stage ?? '-'} · sessions=${rebuildStatus?.processedSessions ?? 0}/${rebuildStatus?.totalSessions ?? '—'} · turns=${rebuildStatus?.processedTurns ?? 0}/${rebuildStatus?.totalTurns ?? '—'} · chunks=${rebuildStatus?.completedChunks ?? 0}/${rebuildStatus?.totalChunks ?? '—'}` : (rebuildInfo.available === false && rebuildInfo.configured ? t('notAvailableLabel') : t('notConfiguredLabel'))),
        rebuildStatus ? kvLine('rebuild-coverage', t('rebuildCoverageLabel'), `sessions=${rebuildCoverage.sessions ?? '—'}% · turns=${rebuildCoverage.turns ?? '—'}% · chunks=${rebuildCoverage.chunks ?? '—'}%`) : null,
        rebuildStatus ? kvLine('rebuild-usage', t('rebuildUsageLabel'), `requests=${rebuildUsage.requests ?? 0} · input=${rebuildUsage.inputTokens ?? 0} · output=${rebuildUsage.outputTokens ?? 0} · total=${rebuildUsage.totalTokens ?? 0}`) : null,
        rebuildStatus?.lastError ? kvLine('rebuild-error', t('rebuildErrorLabel'), rebuildStatus.lastError) : null,
        rebuildInfo.error ? kvLine('rebuild-read-error', t('rebuildErrorLabel'), rebuildInfo.error) : null,
      ]);

      const runtimeInfo = data?.runtime ?? {};
      const channelInfo = data?.channel ?? {};
      const diag = data?.retrievalDiagnostics ?? {};
      const counts = diag.counters ?? {};
      const funnel = diag.funnel ?? {};
      const diagnosticsSection = section('diagnostics', t('diagnosticsTitle'), t('diagnosticsHint'), [
        h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 } }, [
          h(Metric, { key: 'version', label: t('packageVersionLabel'), value: runtimeInfo.packageVersion ?? '—' }),
          h(Metric, { key: 'status', label: t('statusLabel'), value: runtimeInfo.status ?? '—' }),
          h(Metric, { key: 'llm', label: t('llmCallsLabel'), value: counts.llmCalls ?? 0 }),
          h(Metric, { key: 'failed', label: t('llmFailedLabel'), value: counts.llmFailed ?? 0 }),
          h(Metric, { key: 'queries', label: t('retrievalQueriesLabel'), value: funnel.queries ?? 0 }),
          h(Metric, { key: 'injected', label: t('retrievalInjectedLabel'), value: counts.injected ?? 0 }),
        ]),
        kvLine('source-hash', t('sourceHashLabel'), runtimeInfo.sourceHash ?? '—'),
        kvLine('route', t('routeLabel'), `${data?.memoryRoute?.provider ?? '—'} / ${data?.memoryRoute?.model ?? '—'} / ${data?.memoryRoute?.reasoningEffort ?? '—'} (${data?.memoryRoute?.source ?? '—'})`),
        kvLine('channel', t('channelLabel'), `blocked=${channelInfo.blockedSessions ?? 0} · unverified=${channelInfo.unverifiedSessions ?? 0} · allowlist=${(channelInfo.allowlist ?? []).join(', ') || '—'}`),
        kvLine('retrieval-funnel', t('retrievalFunnelLabel'), `results=${funnel.results ?? 0} · candidates=${funnel.candidates ?? 0} · kept=${funnel.kept ?? 0} · rendered=${funnel.rendered ?? 0} · queued=${funnel.queued ?? 0}`),
        kvLine('retrieval-counters', t('retrievalCountersLabel'), `runs=${counts.runs ?? 0} · errors=${counts.errors ?? 0} · degraded=${counts.degraded ?? 0} · toolReads=${counts.toolReads ?? 0} · cited=${counts.citedHits ?? 0}`),
        kvLine('embedding-worker', t('embeddingWorkerLabel'), `spawns=${embeddingInfo?.stats?.spawns ?? 0} · requests=${embeddingInfo?.stats?.requests ?? 0} · failures=${embeddingInfo?.failures ?? 0} · idleReleases=${embeddingInfo?.stats?.idleReleases ?? 0} · lastError=${embeddingInfo?.lastError || '—'}`),
        runtimeInfo.errors?.length ? kvLine('runtime-errors', t('errorsLabel'), runtimeInfo.errors.slice(0, 5).join('；')) : null,
      ]);

      const effectiveConfig = data?.effectiveConfig ?? {};
      const advancedSection = section('advanced', t('advancedTitle'), t('advancedHint'), [
        renderConfigGroup('advanced'),
        h('div', { key: 'legacy-title', style: { color: COLORS.muted, fontSize: 12, fontWeight: 600, marginTop: 12, marginBottom: 4 } }, t('legacyTitle')),
        h('div', { key: 'legacy-hint', style: { color: COLORS.faint, fontSize: 11, lineHeight: 1.5, marginBottom: 6 } }, t('legacyHint')),
        ...LEGACY_FIELDS.map((key) => kvLine(`legacy-${key}`, key, effectiveConfig[key] ?? '—')),
        h('div', { key: 'readonly-title', style: { color: COLORS.muted, fontSize: 12, fontWeight: 600, marginTop: 12, marginBottom: 4 } }, t('readonlyTitle')),
        ...READONLY_FIELDS.map((key) => kvLine(`readonly-${key}`, key, effectiveConfig[key] ?? '—')),
      ]);

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 0 24px', color: COLORS.text } }, [
        h('header', { key: 'header' }, [
          h('h2', { key: 'title', style: { margin: 0, fontSize: 20, fontWeight: 650 } }, t('title')),
          h('p', { key: 'description', style: { margin: '6px 0 0', color: COLORS.muted, fontSize: 13, lineHeight: 1.6 } }, t('description')),
        ]),

        !allowed ? h('div', {
          key: 'workspace-warning',
          style: { color: COLORS.danger, fontSize: 13, lineHeight: 1.6, background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 12, padding: 16 },
        }, t('workspaceOnly')) : null,

        canReadDiary ? h('button', {
          key: 'open-diary', type: 'button', onClick: () => setReadingDiary(true),
          style: { cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            color: COLORS.text, background: COLORS.surface, border: '1px solid ' + COLORS.border,
            padding: '14px 16px', fontSize: 15, borderRadius: 12 },
        }, h('strong', null, '共同日记'), h('span', { style: { color: COLORS.muted, fontSize: 13 } }, '按日期翻阅  ›')) : null,

        groupHeading('group-overview', 'groupOverview', 'groupOverviewHint'),

        h('section', { key: 'status', style: { background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 12, padding: 16 } }, [
          h('div', { key: 'head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 } }, [
            h('h3', { key: 'title', style: { margin: 0, fontSize: 15, fontWeight: 600 } }, t('statusTitle')),
            h('button', {
              key: 'refresh',
              type: 'button',
              onClick: refreshStatus,
              disabled: !sessionKey || status.status === 'loading',
              style: {
                background: 'transparent',
                color: sessionKey ? COLORS.accent : COLORS.faint,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 7,
                padding: '5px 10px',
                fontSize: 12,
                cursor: !sessionKey || status.status === 'loading' ? 'not-allowed' : 'pointer',
              },
            }, status.status === 'loading' ? t('refreshing') : t('refresh')),
          ]),
          !sessionKey ? h('div', { key: 'nosession', style: { color: COLORS.muted, fontSize: 13 } }, t('noSession')) : null,
          status.status === 'error' ? h('div', { key: 'error', style: { color: COLORS.danger, fontSize: 13 } }, format(t('statusError'), { error: status.error })) : null,
          status.status === 'ready' && data?.readEmpty
            ? h('div', { key: 'empty-warning', style: { color: COLORS.danger, fontSize: 12, marginBottom: 8 } }, t('readEmptyHint'))
            : null,
          status.status === 'ready' ? h('div', { key: 'metrics' }, [
            h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 10 } }, [
              h(Metric, { key: 'active', label: t('active'), value: data.active.length }),
              h(Metric, { key: 'archived', label: t('archived'), value: data.archivedCount }),
              h(Metric, { key: 'summary', label: t('summary'), value: data.summaryBytes, suffix: t('bytes') }),
              h(Metric, { key: 'versions', label: t('versions'), value: data.versions }),
              h(Metric, { key: 'mode', label: t('summaryModeLabel'), value: data.summaryMode === 'manual' ? t('modeManual') : t('modeAuto') }),
              h(Metric, { key: 'core', label: t('layerCore'), value: coreItems.length, suffix: `/ ${limits.coreMaxItems}` }),
              h(Metric, { key: 'hits', label: t('layerHits'), value: usageStats?.todayHits ?? 0, suffix: `· ${usageStats?.totalHits ?? 0}` }),
              h(Metric, {
                key: 'dream', label: t('dreamLastRun'),
                value: dreaming?.lastRun?.finishedAt ? displayTime(dreaming.lastRun.finishedAt).slice(11) : t('never'),
              }),
            ]),
            h('div', { key: 'mode-row', style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, flexWrap: 'wrap' } }, [
              h('span', { key: 'curator', style: { color: COLORS.muted, fontSize: 12 } },
                `${t('curatorLabel')}: ${data.curator?.pendingTurns != null ? format(t('curatorPending'), { turns: data.curator.pendingTurns, sessions: data.curator.rootSessions ?? 0 }) : '—'}`),
              data.summaryMode === 'manual'
                ? h('button', {
                  key: 'auto',
                  type: 'button',
                  disabled: actionBusy || !hostWritable,
                  onClick: () => void runAction('state', { mode: 'auto' }),
                  style: { background: 'transparent', color: COLORS.accent, border: `1px solid ${COLORS.border}`, borderRadius: 7, padding: '4px 10px', fontSize: 12, cursor: actionBusy || !hostWritable ? 'not-allowed' : 'pointer' },
                }, t('switchAuto'))
                : null,
            ]),
            data.parseErrors > 0
              ? h('div', { key: 'parse-errors', style: { color: COLORS.danger, fontSize: 12, marginTop: 8 } }, format(t('parseErrors'), { count: data.parseErrors }))
              : null,
            h('div', { key: 'index', style: { marginTop: 14 } }, [
              h('div', { key: 'label', style: { color: COLORS.muted, fontSize: 12, marginBottom: 6 } }, t('indexPreview')),
              indexEntries.length === 0
                ? h('div', { key: 'empty', style: { color: COLORS.faint, fontSize: 12 } }, t('noEntries'))
                : h('div', { key: 'lines', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                  indexEntries.slice(0, 6).map((entry) => h('div', {
                    key: entry.id,
                    title: indexLine(entry),
                    style: {
                      color: COLORS.text,
                      fontSize: 12,
                      lineHeight: 1.5,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      fontFamily: 'var(--dsw-alias-font-mono, ui-monospace, monospace)',
                    },
                  }, indexLine(entry)))),
            ]),
            h('div', { key: 'recent', style: { marginTop: 12 } }, [
              h('div', { key: 'label', style: { color: COLORS.muted, fontSize: 12, marginBottom: 4 } }, t('recent')),
              data.recent.length === 0
                ? h('div', { key: 'empty', style: { color: COLORS.faint, fontSize: 12 } }, t('noEvents'))
                : h('div', { key: 'lines', style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                  data.recent.map((event, index) => h('div', {
                    key: `${event.op}-${index}`,
                    style: { color: COLORS.muted, fontSize: 12, lineHeight: 1.5 },
                  }, `${event.time || ''} ${event.op || ''}${event.id ? ` · ${event.id}` : ''}`))),
            ]),
          ]) : null,
          status.status === 'ready' ? h('div', { key: 'note', style: { color: COLORS.faint, fontSize: 11, marginTop: 10 } }, t('statusNote')) : null,
        ]),

        groupHeading('group-management', 'groupManagement', 'groupManagementHint'),

        coreSection,

        longTermContent,

        data ? h('section', { key: 'entries', style: { background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 12, padding: 16 } }, [
          h('h3', { key: 'title', style: { margin: '0 0 2px', fontSize: 15, fontWeight: 600 } }, t('entriesTitle')),
          h('div', { key: 'hint', style: { color: COLORS.muted, fontSize: 12, marginBottom: 6, lineHeight: 1.5 } }, t('softDeleteHint')),
          entriesContent,
        ]) : null,

        archiveSection,

        data ? h('section', { key: 'management-config', style: { background: COLORS.surface, border: `1px solid ${COLORS.border}`, borderRadius: 12, padding: 16 } }, [
          h('h3', { key: 'title', style: { margin: '0 0 2px', fontSize: 15, fontWeight: 600 } }, t('configTitle')),
          h('div', { key: 'hint', style: { color: COLORS.muted, fontSize: 12, marginBottom: 8, lineHeight: 1.5 } }, t('configHint')),
          renderConfigGroup('management'),
        ]) : null,

        groupHeading('group-retrieval', 'groupRetrieval', 'groupRetrievalHint'),

        retrievalStatusSection,
        renderConfigGroup('retrieval'),
        renderConfigGroup('embedding'),
        renderConfigGroup('assisted'),

        groupHeading('group-organize', 'groupOrganize', 'groupOrganizeHint'),

        organizeStatusSection,
        dreamingSection,
        renderConfigGroup('organize'),

        groupHeading('group-history', 'groupHistory', 'groupHistoryHint'),

        historySection,
        renderConfigGroup('history'),

        groupHeading('group-diagnostics', 'groupDiagnostics', 'groupDiagnosticsHint'),

        diagnosticsSection,

        groupHeading('group-advanced', 'groupAdvanced', 'groupAdvancedHint'),

        advancedSection,
        h('div', { key: 'path', style: { color: COLORS.faint, fontSize: 11, marginTop: 2, lineHeight: 1.5 } }, t('pathNote')),
      ]);
    }

    function apply(ctx) {
      const enMerged = { ...Object.fromEntries(Object.entries(zh).filter(([key]) => !(key in en))), ...en };
      ctx.effect(() => ctx.locale.register(NS, { zh, en: enMerged }), 'dsh-memory-feiyu: locale');

      const t = ctx.locale.bind(NS);
      const scope = ctx.configForms.get(NAMESPACE);

      // Host 未返回 privateWorkspace 时保持空值，页面退回只读，不猜测工作区。
      const PRIVATE_WORKSPACE = '';
      const normalizePath = (value) => String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      const workspaceAllowed = (rootValue = PRIVATE_WORKSPACE, requireSession = false) => {
        try {
          const snapshot = ctx.sessions?.list?.getSnapshot?.();
          const sessions = Object.values(snapshot?.byId ?? {});
          if (sessions.length === 0) return !requireSession;
          const main = sessions.find((item) => (item?.retainedBy?.mainView ?? 0) > 0) ?? sessions[0];
          const cwd = normalizePath(main?.cwd);
          const root = normalizePath(rootValue);
          return cwd === root || cwd.startsWith(`${root}\\`);
        } catch {
          return !requireSession;
        }
      };

      // Host 端读取是首选：它直接读自己的记忆库，不受会话工作目录影响。
      // 工作区判断在拿到 Host 返回的 privateWorkspace 后做，不写死任何机器路径。
      let hostError = '';
      const readHostState = async (signal) => {
        try {
          const response = await fetch('/api/dsh-memory-feiyu/state', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-dsh-memory-client': 'dsh-memory-feiyu/1',
            },
            body: '{}',
            credentials: 'same-origin',
            signal,
          });
          if (!response.ok) {
            hostError = `HTTP ${response.status}`;
            return null;
          }
          const body = await response.json();
          if (!body?.ok) {
            hostError = body?.error || '接口返回失败';
            return null;
          }
          return body;
        } catch (error) {
          if (signal?.aborted) throw error;
          hostError = String(error?.message ?? error);
          return null;
        }
      };

      const loadMemory = async (sessionIds, signal) => {
        const host = await readHostState(signal);
        if (host) {
          const active = Array.isArray(host.active) ? host.active : [];
          const deleted = Array.isArray(host.deleted) ? host.deleted : [];
          const versions = Array.isArray(host.versions) ? host.versions : [];
          const summaryText = stripHeader(host.summaryText ?? '');
          return {
            active,
            deleted,
            archivedCount: host.archivedCount ?? 0,
            summaryText,
            summaryHash: host.summaryHash ?? '',
            privateWorkspace: host.privateWorkspace ?? PRIVATE_WORKSPACE,
            workspaceAllowed: workspaceAllowed(host.privateWorkspace ?? PRIVATE_WORKSPACE),
            summaryBytes: host.summaryBytes ?? new TextEncoder().encode(summaryText).length,
            versions: versions.length,
            versionNames: versions,
            summaryMode: host.summaryMode ?? 'auto',
            hostAuth: 'ok',
            longTerm: host.longTerm ?? null,
            longTermLocks: host.longTermLocks ?? [],
            longTermForgottenList: host.longTermForgottenList ?? [],
            curator: host.curator ?? null,
            parseErrors: host.parseErrors ?? 0,
            parseErrorDetails: Array.isArray(host.parseErrorDetails) ? host.parseErrorDetails : [],
            stateRecovered: host.stateRecovered === true,
            recent: (Array.isArray(host.recent) ? host.recent : []).map((event) => ({
              op: event.op,
              id: event.id,
              time: typeof event.ts === 'string' ? event.ts.slice(11, 16) : '',
            })),
            indexEntries: active,
            // v2.0：浮动核心 / 命中 / 冷库 / Dreaming / 上限，全部来自 Host 真实状态
            core: host.core ?? null,
            usage: host.usage ?? null,
            activity: host.activity ?? null,
            archive: host.archive ?? null,
            dreaming: host.dreaming ?? null,
            limits: host.limits ?? null,
            deep: host.deep ?? null,
            memoir: host.memoir ?? null,
            taxonomy: host.taxonomy ?? null,
            retrieval: host.retrieval ?? null,
            memoryRoute: host.memoryRoute ?? null,
            history: host.history ?? null,
            runtime: host.runtime ?? null,
            channel: host.channel ?? null,
            assisted: host.assisted ?? null,
            embedding: host.embedding ?? null,
            retrievalDiagnostics: host.retrievalDiagnostics ?? null,
            effectiveConfig: host.effectiveConfig ?? null,
            readEmpty: false,
            sessionUsed: 'host',
            error: '',
          };
        }

        if (!ctx.remote?.workspaceFiles?.readBytes) throw new Error(zh.filesUnavailable);
        const ids = (Array.isArray(sessionIds) ? sessionIds : [sessionIds]).filter(Boolean);
        let lastError = hostError;

        const onError = (message) => {
          if (!lastError) lastError = message;
        };

        const readBytes = async (id, relative) => {
          for (const base of [MEMORY_ABS_DIR, MEMORY_DIR]) {
            try {
              const result = await ctx.remote.workspaceFiles.readBytes(id, `${base}/${relative}`, {}, signal);
              const text = decode(result.data);
              if (text) return text;
            } catch (error) {
              if (signal?.aborted) throw error;
              onError(String(error?.message ?? error));
            }
          }
          return '';
        };

        const listVersions = async (id) => {
          for (const base of [MEMORY_ABS_DIR, MEMORY_DIR]) {
            try {
              const listing = await ctx.remote.workspaceFiles.list(id, `${base}/summary_history`, signal);
              const names = (listing.entries ?? [])
                .map((entry) => entry.name ?? '')
                .filter((name) => /^\d{4,}\.md$/.test(name))
                .sort();
              if (names.length > 0) return names;
            } catch (error) {
              if (signal?.aborted) throw error;
              onError(String(error?.message ?? error));
            }
          }
          return [];
        };

        const readAll = async (id) => {
          const raw = await readBytes(id, 'raw_memories.md');
          if (!raw.trim()) return null;
          const [summaryRaw, archiveRaw, journalRaw] = await Promise.all([
            readBytes(id, 'memory_summary.md'),
            readBytes(id, 'archive/raw_memories.md'),
            readBytes(id, 'journal.jsonl'),
          ]);
          const versionNames = await listVersions(id);
          const entries = parseEntries(raw);
          const recent = journalRaw
            .split('\n')
            .filter(Boolean)
            .slice(-3)
            .map((line) => {
              try {
                const event = JSON.parse(line);
                return {
                  op: event.op,
                  id: event.id,
                  time: typeof event.ts === 'string' ? event.ts.slice(11, 16) : '',
                };
              } catch {
                return null;
              }
            })
            .filter(Boolean)
            .reverse();
          const summaryText = stripHeader(summaryRaw);
          return {
            active: entries.filter((entry) => entry.status !== 'deleted'),
            deleted: entries.filter((entry) => entry.status === 'deleted'),
            archivedCount: parseEntries(archiveRaw).length,
            summaryText,
            summaryHash: '',
            privateWorkspace: PRIVATE_WORKSPACE,
            workspaceAllowed: workspaceAllowed(),
            summaryBytes: new TextEncoder().encode(summaryText).length,
            versions: versionNames.length,
            versionNames,
            summaryMode: 'auto',
            hostAuth: 'unavailable',
            longTerm: { indexOk: true, locks: 0, forgotten: 0 },
            longTermLocks: [],
            longTermForgottenList: [],
            curator: null,
            parseErrors: 0,
            parseErrorDetails: [],
            stateRecovered: false,
            recent,
            indexEntries: entries.filter((entry) => entry.status !== 'deleted'),
            // 文件回退模式下拿不到命中/核心/Dreaming 的真实状态：显式留空，避免伪造数据。
            core: null,
            usage: null,
            activity: null,
            archive: { total: parseEntries(archiveRaw).length, bytes: archiveRaw.length },
            dreaming: null,
            limits: null,
            readEmpty: false,
            sessionUsed: id,
            error: '',
          };
        };

        for (const id of ids) {
          const result = await readAll(id);
          if (result) return result;
          if (signal?.aborted) return null;
        }

        return {
          active: [],
          deleted: [],
          archivedCount: 0,
          summaryText: '',
          summaryHash: '',
          summaryBytes: 0,
          versions: 0,
          versionNames: [],
          summaryMode: 'auto',
          hostAuth: 'unavailable',
          longTerm: { indexOk: true, locks: 0, forgotten: 0 },
          longTermLocks: [],
          longTermForgottenList: [],
          curator: null,
          parseErrors: 0,
          parseErrorDetails: [],
          stateRecovered: false,
          recent: [],
          indexEntries: [],
          core: null,
          usage: null,
          activity: null,
          archive: null,
          dreaming: null,
          limits: null,
          readEmpty: true,
          sessionUsed: '',
          error: lastError,
          sessionsTried: ids.length,
        };
      };

      const memoryAction = async (action, payload) => {
        const response = await fetch(`/api/dsh-memory-feiyu/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-dsh-memory-client': 'dsh-memory-feiyu/1',
          },
          body: JSON.stringify(payload ?? {}),
          credentials: 'same-origin',
        });
        let body = null;
        try {
          body = await response.json();
        } catch {
          body = null;
        }
        if (!response.ok || !body?.ok) throw new Error(body?.error || `HTTP ${response.status}`);
        return body;
      };

      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'memory',
        order: 20,
        label: () => t('nav'),
        locale: NS,
        inject: () => ({ scope, loadMemory, memoryAction, workspaceAllowed,
          subscribeSessions: listener => ctx.sessions?.list?.subscribe?.(listener) }),
      }, MemorySection)), 'dsh-memory-feiyu: settings section');
    }

    return {
      inject: ['slots', 'locale', 'configForms', 'remote', 'remote.workspaceFiles', 'sessions'],
      apply,
    };
  },
});
