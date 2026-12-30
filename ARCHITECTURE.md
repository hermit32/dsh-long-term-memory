# 架构说明（2.4.2）

本文描述 `dsh-memory-feiyu` 在 DeepSeek Harness 中的实际结构、数据流与不变量。配置的完整键值见仓库根目录 `cordis.patch.yml` 与 `install/config.template.yml`。

## 1. 插件在 DSH 中的位置

`dsh-memory-feiyu` 同时是 DSH bundle、Host 插件和 Web 客户端插件：

```text
DSH profile/
  package.json                    dsh.profile.bundles 包含 dsh-memory-feiyu
  cordis.patch.yml                本插件配置（privateWorkspace / memoryDir / 预算等）
  node_modules/dsh-memory-feiyu -> 插件仓库（link: 或复制安装）
    lib/index.js                  Host 入口：工具、Host API、注入钩子、调度
    lib/client.js                 浏览器侧「设置 → 记忆」页面
    cordis.patch.yml              随包默认配置（通用工作区占位）
    runtime/embedding/            安装后的 Python、site-packages、worker（不进 ZIP）
    models/embedding/...          安装后的 BGE-M3 ONNX INT8（不进 ZIP）
```

运行期数据只写入 `config.memoryDir`，不写入插件目录；向量索引在 `memoryDir/vectors/`。`privateWorkspace` 是工具与注入的工作区边界。

## 2. 模块职责

### 核心与存储

| 模块 | 职责 |
|---|---|
| `lib/index.js` | Host 入口：Config schema、工具注册、Host API、`agent/pre-step` 与 `turn/end` 钩子、队列、渠道门禁 |
| `lib/store.js` | 短期记忆、长期记忆版本、冷库、墓碑、修订、原子写、损坏隔离与索引修复 |
| `lib/summary.js` | 长期记忆锁定块、引用解析、删除清洗、版本哈希校验 |
| `lib/core.js` | 浮动核心的解析、渲染、容量、来源校验、墓碑与历史 |
| `lib/usage.js` | 有效命中 WAL（`usage.jsonl`）与折叠快照（`usage.json`） |
| `lib/activity.js` | 活跃度评分、低活跃归档选择（纯函数） |
| `lib/config.js` | 默认值、配置校验、上下文预算、embedding 路径自动解析、工作区路径判定 |
| `lib/text.js` | UTF-8 字节、token 估算、按预算截断 |
| `lib/search.js` | 精确 ID、标签、关键词与中文 n-gram 检索打分 |
| `lib/types/index.d.ts` | 对外类型声明 |

### 整理、深度与回忆

| 模块 | 职责 |
|---|---|
| `lib/curator.js` | Curator 按轮次提取短期记忆，新根会话首次发言时按需综合长期摘要；耐久性闸门、证据校验、锁定/删除保护 |
| `lib/dreaming.js` | Dreaming：低频综合短期记忆 → 浮动核心 + 重要经历提名；CAS、快照与回滚 |
| `lib/deepmem.js` | 深度记忆：回合抽取、增量提取、周期整合、纠错/合并/关联、共同回忆录补全 |
| `lib/memoir.js` | 共同回忆录：时间序条目、版本快照、关联、归档/恢复 |
| `lib/diary.js` | 按日期组织共同经历，支持原话搜索和关联日期跳转 |
| `lib/taxonomy.js` | 六大类 / 23 个二级分类、分类推断与覆盖统计 |
| `lib/lifecycle.js` | 有效性/时效、情感显著性、合并计划与变更历史 |
| `lib/rebuild-core.js` | 2C-4 历史重建：会话读取、分块、证据校验、脱敏与稳定哈希 |

### 检索与注入

| 模块 | 职责 |
|---|---|
| `lib/injection.js` | 完整快照、增量同步、索引渲染、压缩后重注入 |
| `lib/retrieval.js` | 相关性召回：摘要小节、短期条目、回忆的按需选择与预算 |
| `lib/unified.js` | 统一检索：摘要/活跃/冷库/回忆录/核心/关联链，统一打分与状态标注 |
| `lib/retrieval-log.js` | 检索元数据日志与轮转（不含正文） |
| `lib/channel-guard.js` | 模型渠道白名单、主聊天渠道门禁、历史三态判定 |
| `lib/assisted-retrieval.js` | 模型辅助检索（默认配置 `assistedEnabled=false`，影子诊断 `assistedShadow=true`） |
| `lib/embedding/client.js` | Python stdio worker 客户端：惰性启动、并发队列、超时、熔断、空闲释放、不记录正文 |
| `lib/embedding/index-store.js` | 向量索引：分块、增删改、压实、按稳定 ID 对账 |
| `lib/embedding/retriever.js` | 向量召回 |
| `lib/embedding/fusion.js` | 关键词与向量候选融合 |
| `lib/feiyu.js` | 摘要/预算辅助与时间显示 |

### 客户端与维护

| 模块/脚本 | 职责 |
|---|---|
| `lib/client.js` | React 设置页：总览、短期/长期/核心/冷库/回忆录、Dreaming、Deep、向量、检索、渠道、诊断、配置表单 |
| `scripts/repair-summary-index.mjs` | 修复长期版本索引；默认是**真正只读检查**（不调用 store.init，不创建/修改任何文件），只有 `--apply` 才写 |
| `scripts/migrate-cursors.mjs` | 游标迁移，默认 dry-run |
| `scripts/rebuild-history.mjs` | 全量历史重建 CLI；实时模型必须显式 `--live`，输出目录独立 |
| `scripts/deep-backfill.mjs` | 深度记忆历史回溯：分批、断点、幂等、重试 |
| `scripts/eval-retrieval.mjs`、`scripts/evaluate-*.mjs` | 检索评估，不参与安装与自动运行 |
| `scripts/deploy-2c41.mjs` | 高风险部署辅助，路径由环境变量提供，默认不执行 |

## 3. 关键不变量

1. **短期记忆是事实源**：长期记忆、浮动核心、摘要和回忆录都必须能追溯到短期 ID 或明确的对话证据。
2. **删除是软删除**：`raw_memories.md` 保留正文并标记 deleted；`tombstones.jsonl` 只追加；已删除内容不得复活。
3. **锁定块逐字保留**：用户编辑产生的 `feiyu-lock` 块，AI 改写会被 `summary.js` 拒绝。
4. **遗忘保护**：长期合成、Dreaming 回滚、深度更新都检查已删除/已遗忘文本或指纹。
5. **注入幂等**：快照只由文件内容与稳定配置生成；内容不变不重复注入；同轮写入合并为一条。
6. **预算双向约束**：配置为正数时同时受字节与 token 约束；默认配置中若干注入预算为 `0`（不限），但各层仍有独立容量与单条保护。
7. **fail-closed**：Host 认证缺失/异常返回 503/403；设置页 Host 不可用时只读，不回退弱认证。
8. **根会话独占**：子代理、fork、其他工作区会话不能读写私人记忆。
9. **渠道隔离**：后台记忆任务只走 `deepseek-account` 白名单；主聊天渠道不白名单时不注入、不返回私人正文。`memory_taxonomy` 只有纯静态 `tree` 操作免渠道验证，`coverage`/`assign`/`classify` 走普通渠道授权。
10. **长期摘要保留优先**：快照按当前模型上下文动态规划预算，超长长期摘要不再被旧 `scopeMaxBytes`/`maxBytes` 固定上限截到 12KB/14KB；全局摘要仍优先保留，完整快照仍受模型上下文字节/token 预算保护。
11. **升级不覆盖用户数据**：安装器用 YAML 解析器识别 profile 配置（保留其他插件/注释/自定义值），升级时保留已有配置与路径、只补齐缺失键；路径冲突或覆盖未确认即停止；写入前在全新目录备份 profile 并在恢复前校验完整性与 SHA-256，失败自动恢复；不迁移/删除记忆。

## 4. 一次写入与同步路径

```text
memory_add / memory_update / memory_forget / memory_restore
  → 秘密检测
  → 指纹与墓碑/遗忘检查
  → 原子写 raw_memories.md + journal.jsonl + state/revisions
  → 更新活跃度基线
  → 标记存活根会话待同步
turn/end
  → settleHits：把本轮有效引用写入 usage.jsonl
  → Curator 阈值检查（工作区级未整理回合）
  → Deep 增量检查
  → 注入合并（agent.inbox.replace）
agent/pre-step
  → 渠道/工作区/根会话门禁
  → 首轮兜底：缺失快照则完整注入
  → 有变化则增量（含删除/归档失效通知）；首轮、压缩后或增量无法表达时走完整快照
  → 空会话不接收后台广播，下一次 pre-step 兜底完整快照
  → 自动召回（检索 + 预算 + 去重）
  → 上下文增量注入
```

完整快照和增量都通过同一个注入调度器输出；`inbox.replace()` 保证同一轮最多一条待处理记忆消息。

## 5. Curator、Dreaming、Deep 与 2C-3

### Curator 的两种触发方式

- 短期整理：工作区级根会话未整理完整回合达到 `curatorThresholdTurns=20`；新会话、结束会话也可提前触发。
- 短期整理只提取原子短期事实，要求 `memoryType`、证据原文与耐久性闸门；排障、命令、路径、单次结果不进入长期候选。
- 新根会话首次发言时异步检查长期综合，有变化才调用模型。读取当前长期记忆、锁定块、变更短期全文、人物候选与遗忘占位，输出完整 Markdown；锁定/删除引用校验失败则保留旧版本。
- 长期版本写入 `summary_history/`；首次启用只建立游标，`curatorBackfill=true` 才回填历史。

### Dreaming

- 低频（间隔、新增条数、热度变化三者之一）维护浮动核心，并持久化重要经历提名，等待长期综合成功后确认。
- 计划与提交使用核心状态指纹 CAS；提交前写 `dream/<runId>/` 快照与哈希清单；回滚拒绝复活已删核心或改写固定条目。
- 输出预算从 `dreamingMaxOutputTokens` 起，截断后按上限阶梯提升，最高 `dreamingMaxOutputTokensCap`。

### Deep 深度记忆

- 回合抽取只接受用户自己发送的消息；过滤注入快照、运行时上下文、技能目录、压缩摘要、子代理内容。
- 增量提取在未处理回合达到阈值时运行；模型不可用时降级为规则提取。
- 周期整合默认每新增 15 条短期记忆处理一批，检索少量相关旧记录。每批自动请求最多两次，允许关联和有证据的更正，不自动合并重复项。
- 证据区分 `fact` 与 `inference`；推断必须带依据与可信度。
- 共同回忆录按时间序组织，写入前留快照，关联指向短期 ID。

### 模型辅助检索（实验）

- `assistedEnabled=false`：关闭正式辅助筛选，保持 2.3.2 原有检索/注入行为。
- `assistedShadow=true`、`assistedProvider=deepseek-account`、`assistedModel=deepseek-flash`：只记录匿名影子诊断，不改变正式注入。
- 代码完整保留；默认不启用，也不切换第三方渠道。

### 2C-4 历史重建

- `scripts/rebuild-history.mjs` 使用独立输出目录；默认不调用真实模型，显式 `--live` 才使用 `deepseek-account`。
- 重建器只读指定会话目录与生产遗忘策略，不修改生产记忆。
- 中间数据（facts、memoirs、manifest、checkpoint）与最终记忆目录分离；写入前做证据校验与脱敏。

## 6. 检索与本地向量

- **关键词路径**：精确 ID、标签、关键词、中文 n-gram；冷库不参与默认搜索，回忆过去用 `memory_recall` 或 `memory_lookup`。
- **向量路径**：BGE-M3 ONNX INT8，1024 维，CLS pooling + L2 归一化；worker 只通过 stdin/stdout 通信，不监听端口。
- **索引一致性**：索引条目带稳定来源、内容哈希和状态；新增/更新/删除/归档/恢复都会更新；重建期间不写增量，完成后按 source+stableId+contentHash+status 对账并压实。
- **混合检索**：关键词分与语义相似度融合，输出统一候选；阈值与注入上限见配置中的 `embedding*`、`retrieval*` 字段。
- **降级**：worker 缺失、模型缺失、超时、崩溃或熔断时自动回退关键词检索；不阻断聊天，不静默假称向量可用。
- **隐私**：worker 日志与响应不含输入正文；检索日志只写元数据；模型权重与 Python 运行时不进入分发包。

## 7. 原子写、恢复与并发

- 写入使用临时文件 + rename；`state.json.bak` 用于回退；损坏块隔离到 `corrupt/` 并写 `parse-diagnostics.json`。
- `summary_history/index.json` 与版本文件不一致时进入只读保护，先运行 `repair-summary-index.mjs`。
- `usage.jsonl` 是 append-only WAL，超过 `usageCompactAfterLines` 折叠为 `usage.json`。
- 单进程内写操作串行化；长期写入有锁。跨进程没有完整协调，**同一记忆目录只应由一个 DSH 实例写**。

## 8. Host API 与设置页

- `POST /api/dsh-memory-feiyu/state`：各层状态、总览、核心、命中、Dreaming、Deep、回忆录、检索、向量、运行诊断、配置。
- `POST /api/dsh-memory-feiyu/diary` 按日期和关键词读取共同日记。
- `POST /api/dsh-memory-feiyu/{update,history,revert,forget,restore,rollback,...}`：短期、长期与核心操作。
- 冷库、Dreaming、Deep、回忆录、维护动作在同一个前缀下按 action 分发。
- 所有接口经 Host/Origin + Cookie/Peer 认证检查；设置页在 Host 认证不可用时只读。
- 设置页只对当前 `privateWorkspace` 根会话展示内容；其他工作区禁用操作。

## 9. 安全边界

- 记忆工具只在 `privateWorkspace` 内注册；根会话独占。
- 密码、令牌、密钥通过模式检测拒绝写入，覆盖正文、概述、标签、来源、上下文、引文、证据和删除原因。
- 工作区隔离是应用层边界，不是操作系统级多用户隔离；记忆目录 ACL 需单独收紧。
- 渠道白名单与历史三态检查用于阻止私人记忆被非白名单模型继续发送；已落盘历史不会被插件擦除。
- `privateWorkspace`、`memoryDir`、`globalMemoryDir` 必须为绝对路径；安装脚本会写入用户选择的路径，不在源码中写死。
