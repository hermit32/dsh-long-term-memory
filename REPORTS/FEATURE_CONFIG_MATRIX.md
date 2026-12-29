# 生产 2.4.0-2c4.0 与候选包功能/配置对照

## 1. 基线

- 生产插件内部版本：`2.4.0-2c4.0`（`package.json` 与 `/state` 均以生产源码为准）。
- 基线来源：生产实际加载的插件源码 + desktop profile 中 `dsh-memory-feiyu` 实际生效配置。
- 公开 GitHub 2.0.2 仅作版本与文档参考（参考提交 `c1d51ba`），不作为功能基线。
- 本对照不列出真实生产路径、真实用户名或私人称呼。

## 2. 功能对照

| 功能 | 生产 | 候选 | 说明 |
|---|---|---|---|
| 短期记忆 | 有 | 有 | 原子事实、增删改、历史/回退、活跃度、容量归档 |
| 长期记忆 | 有 | 有 | AI 综合、锁定块、版本历史、回滚、删除/遗忘保护 |
| 浮动核心 | 有 | 有 | ≤10 条、来源校验、重合检测、固定、历史、墓碑 |
| 冷库 Archive | 有 | 有 | 容量溢出/手动归档、只读回忆、显式恢复 |
| 共同回忆录 | 有 | 有 | 时间序、版本、关联、归档/恢复、变更日志 |
| Curator 两阶段 | 有 | 有 | 短期提取 + 长期合成；耐久性闸门、证据校验 |
| Dreaming | 有 | 有 | 周期/新增/热度触发；CAS、快照、回滚 |
| Deep 深度记忆 | 有 | 有 | 回合过滤、增量提取、周期整合、纠错/关联/失效 |
| 分类体系 | 有 | 有 | 六大类 / 23 个子类、覆盖统计 |
| 生命周期 | 有 | 有 | TTL、失效、合并、替代、历史 |
| 纠错与遗忘 | 有 | 有 | 软删除、墓碑、遗忘清单、长期/核心清理 |
| 回滚 | 有 | 有 | 短期修订、长期版本、核心历史、Dreaming 快照 |
| 上下文增量注入 | 有 | 有 | 首轮兜底、增量优先；首轮/压缩/增量无法表达时完整快照；删除走增量失效通知 |
| 压缩恢复 | 有 | 有 | 原生压缩后重注入最新记忆 |
| 跨会话同步 | 有 | 有 | 空会话不接收后台广播，下一次请求前由 `pre-step` 完整快照兜底，随后增量同步 |
| 长期摘要动态预算 | 有 | 有 | 按当前摘要/新增材料/模型上下文动态规划 |
| 写入保护 | 有 | 有 | 锁定块、删除引用、秘密检测、CAS/版本保护 |
| 相关性与统一检索 | 有 | 有 | `memory_lookup`、每轮自动召回、检索元数据日志 |
| 本地向量记忆 | 有 | 有 | Python embedding worker、BGE-M3 ONNX INT8、向量索引 |
| 混合检索与降级 | 有 | 有 | 关键词 + 向量融合；失败降级关键词 |
| 模型辅助检索 | **关闭**（`assistedEnabled=false`） | **关闭**，保留 | `assistedShadow=true`，只匿名影子诊断，不改变正式注入 |
| 后台记忆模型渠道 | `deepseek-account` / `deepseek-flash` / low | 同左 | 未切换渠道，未增加第三方回退 |
| 完整设置界面 | 有 | 有 | 总览、短期/长期/核心/冷库/回忆录、Dreaming/Deep、向量、检索、渠道、配置 |
| 诊断工具 | 有 | 有 | 状态 API、`runtime.json`、检索/调用日志、自检/评估脚本 |
| 维护/迁移/重建/测试脚本 | 有 | 有（全部保留） | 高风险脚本不自动执行；路径自动解析或参数提供 |
| 历史重建（2C-4） | 有 | 有 | `rebuild-history.mjs` + `rebuild-core.js`；实时模型显式 `--live` |
| 向量运行环境安装 | 生产已安装 | 自动安装 | Python 3.12.8 embeddable + 固定 wheel + worker + 模型 |
| 模型下载/完整性校验 | — | 新增发布工程 | URL/版本/字节数/SHA-256 固定；支持本地目录离线安装 |
| 虚构演示数据 | 公开 2.0.2 有 | 有 | 阿澈 / 小满；不是生产数据 |
| 私有记忆/聊天/凭据 | 不进入发布包 | 不进入发布包 | 由扫描与人工清单确认 |

## 3. 配置对照

对比方法：

1. 读取生产 profile 的 `dsh-memory-feiyu` 配置块（140 个显式键）；
2. 合并 `lib/config.js` 的 `DEFAULT_CONFIG`（生产实际生效值共 161 键，含 embedding 路径）；
3. 读取候选 `cordis.patch.yml` 的完整配置（158 键；省略 3 个自动解析的 embedding 路径；工作区路径为通用占位）；
4. 比较所有非路径键。

结果：

- 比较非路径键：**155 个，0 个不一致**；
- 物理路径键：`privateWorkspace`、`memoryDir`、`globalMemoryDir` 按发布要求替换为 `C:\memory-workspace` 系列占位；
- `embeddingPython` / `embeddingWorker` / `embeddingModelDir`：候选由插件根目录自动解析，不写死；可用 profile 字段或 `DSH_MEMORY_EMBEDDING_*` 覆盖；
- 生产显式配置中的 `assistedEnabled: false`、`assistedShadow: true`、`assistedTriggerMode: always`、`assistedProvider: deepseek-account`、`memoryModelProvider: deepseek-account`、`memoryModel: deepseek-flash` 等均保留；
- 生产关闭的实验项不在候选默认启用；
- 生产开启项（Curator、Dreaming、Deep、向量检索、自动召回等）在候选中开启。

关键数值抽查（详见 `cordis.patch.yml`）：

| 键 | 值 |
|---|---:|
| `scopeMaxBytes` / `scopeMaxTokens` / `maxBytes` | 0 / 0 / 0 |
| `maxActiveMemories` | 500 |
| `rawArchiveMaxBytes` | 900000 |
| `curatorEnabled` / `longTermMode` | true / apply |
| `curatorThresholdTurns` | 20 |
| `dreamingEnabled` / `deepEnabled` | true / true |
| `retrievalMaxBytes` / `retrievalMaxTokens` | 24000 / 6000 |
| `retrievalCandidatesMax` / `retrievalInjectMax` | 30 / 12 |
| `embeddingEnabled` | true |
| `embeddingThreads` / `embeddingBatchSize` | 4 / 16 |
| `embeddingVectorOnlyMin` | 0.62 |
| `memoryModelProvider` / `memoryModel` | deepseek-account / deepseek-flash |
| `assistedEnabled` / `assistedShadow` | false / true |

## 4. 代码层差异（只列与发布/脱敏有关的部分）

| 文件 | 差异 | 是否改变功能 |
|---|---|---|
| `lib/config.js` | 移除硬编码 embedding 路径，改为插件根自动解析 + 环境变量/配置覆盖 | 不改算法；使安装可重定位 |
| `lib/embedding/client.js` | 默认路径改自动；把 `embeddingModelDir` 通过 `FEIYU_EMBED_MODEL_DIR` 传给 worker | 修复“配置模型目录未传递给 worker”的接线问题；其他逻辑不变 |
| `install/embedding/embed_worker.py` | 默认模型目录改为相对插件根 | 不改变模型加载/编码/池化 |
| `lib/client.js` | 去掉硬编码绝对记忆目录与私人默认工作区；Host 不可用时相对路径回退；提示文案去私有路径 | 不删 UI 功能；Host 状态接口仍为首选 |
| 提示词文件（`curator.js`、`dreaming.js`、`deepmem.js`、`injection.js`、`rebuild-core.js`、`unified.js` 等） | 私人称呼/私有工作区名替换为“用户/私人工作区/本工作区”，人设文件名改为 `PERSONA.md` | 提示词结构、字段、约束条数不变 |
| `lib/taxonomy.js` | 分类描述改“用户”；关系关键词中的私人称呼替换为虚构示例 | 分类树与推断逻辑不变 |
| `lib/channel-guard.js` + `lib/index.js` | `memory_taxonomy` 仅纯静态 `tree` 免渠道；`coverage`/`assign`/`classify` 走普通渠道授权 | 收紧私人数据访问范围，其余门禁逻辑不变 |
| `lib/index.js` `/state` | `version` 改为读取 `package.json`（`PACKAGE_VERSION`） | 修正硬编码 `2.1.0`；接口结构不变 |
| `lib/curator.js` 提示词 | 私人领域分区改为“长期关注的领域”，去掉具体私人领域示例；私人称呼改“用户” | 提示词结构/约束条数不变 |
| `scripts/repair-summary-index.mjs` | 无 `--apply` 时不再调用 `store.init()`，直接只读检查 | 只读检查不再创建/修改任何文件 |
| `install/configure-profile.mjs` / `install/install.ps1` | 升级保留已有配置与路径、只补缺失键；路径冲突停止；`-ConfirmOverwrite` 展示差异后覆盖；写前备份、失败自动恢复 | 安装工程增强；不改插件运行时 |
| `install/configure-profile.mjs` + `yaml@2.9.1`（RC3） | 以 YAML Document/AST 识别与合并本插件条目；支持引号/行内注释/BOM/键顺序；其他插件与注释保留；不安全结构停止 | 仅安装器；不影响插件运行时，新增安装期依赖 |
| 备份/恢复（RC3） | 全新备份目录；`complete`/`installId`/profile/SHA-256/目标状态全部校验后才恢复；外部修改停止恢复；记录 pnpm 产生的锁文件状态 | 仅安装器；不迁移/删除记忆 |
| 测试（RC3） | 新增 YAML/回滚安全/连续 12 次强制完整快照测试；RC2 七项更新保留 | 未改算法；553/553 通过 |
| 维护脚本 | 生产路径改为 `DSH_HOME`/当前工作区/显式参数/环境变量；移除固定内部验收目录 | 算法不变；高风险脚本默认不执行 |
| `package.json` | 内部版本保留；许可证与公开仓库 2.0.2 对齐为 MIT；移除 npm `private`；补充发布元数据 | 不改变插件运行时 |
| 测试 | 私有路径/称呼/私人背景测试材料全部改为完全虚构内容；过期测试更新到当前设计；新增安装器/只读/渠道/版本测试 | 未降低断言；RC2 测试 542/542 通过 |

## 5. 打包差异（有意为之）

- 不包含 `node_modules/`；依赖由 `pnpm-lock.yaml` 安装。
- 不包含模型权重、Python 运行时与 wheel；由安装器按固定 URL/SHA-256 获取或离线复制。
- 不包含生产记忆、日志、向量索引、备份、真实人设、凭据。
- 新增安装器、文档、虚构演示、报告、`MANIFEST.json` 与 `FILE_MANIFEST.sha256`。
- 内部版本号保持 `2.4.0-2c4.0`；没有创建公开版本号。

## 6. RC2 对 RC1 问题的处理结果

| 项目 | RC1 状态 | RC2 处置 |
|---|---|---|
| 7 项自动化测试失败 | 生产源码带入，原样保留 | 逐项复核为过期测试预期（非功能缺陷），更新测试到当前设计并补边界断言；未改正常算法/限制 |
| `/state` `version` 返回 `2.1.0` | 硬编码 | 改为读取 `package.json`，隔离实例实测返回 `2.4.0-2c4.0` |
| `repair-summary-index.mjs` 只读检查会创建文件 | 调用 `store.init()` | 无 `--apply` 时不初始化、不写盘；新增目录树/哈希一致性回归测试 |
| `memory_taxonomy` 整个工具免渠道 | 私人数据操作可绕过渠道门禁 | 仅 `tree` 免渠道；`coverage`/`assign`/`classify` 走授权，拒绝时无写入 |
| 安装器升级可能覆盖已有配置/路径 | 无合并/确认/回滚 | 默认保留已有值与路径、只补缺失键；冲突停止；`-ConfirmOverwrite` 展示差异后覆盖；写前备份、失败自动恢复；不迁移删除记忆 |
| 自然语言私人背景残留（8 个测试文件等） | 扫描器遗漏 | 全仓库人工自然语言审查并改写为无关虚构内容；通用关键词保留 |

本轮未发现需要暂停并上报的真实功能缺陷。Windows 以外平台的安装仍未验证。

## 7. RC3 对 RC2 问题的处理结果

| 项目 | RC2 状态 | RC3 处置 |
|---|---|---|
| YAML 识别/合并 | 严格正则，漏掉引号/注释/BOM/键顺序等合法写法 | 使用 `yaml@2.9.1` Document/AST 识别与合并；保留其他配置/注释；无法安全解析时停止 |
| 回滚安全 | 可能复用旧备份、未校验备份文件哈希、缺备份仍成功、无配置变化跳过备份 | 全新备份目录；完整性/所属 profile/installId/SHA-256/目标状态校验后才恢复；无配置变化也备份并记录 pnpm 锁文件状态；失败返回非零 |
| 灾难恢复文档 3.4 | 与路径冲突确认机制不一致 | 改为首次安装直接显式指定恢复记忆目录，并说明 `-KeepExistingPaths` / `-ConfirmOverwrite` 机制 |
| 强制完整快照测试 | 只有增量累计上限测试 | 新增 12 轮连续压缩恢复的完整快照测试（内容、同步状态、去重） |
| 记忆筛选行为 | RC2 通用化筛选方案 | 按第二轮审查决定不实施自定义过滤词配置、不恢复私人关键词 |
| 配置默认值 | 155 个非路径键与生产一致 | 未改配置默认值；仅新增 `yaml` 安装期依赖并更新锁文件/清单 |
