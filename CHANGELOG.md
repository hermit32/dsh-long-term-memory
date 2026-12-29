# 更新记录

## 2.4.0 · 2026-12-29

- 完整安装包含本地向量检索、Python worker 与固定版本的模型下载和校验。保留 Deep、共同回忆录、混合检索、跨会话增量同步与压缩恢复。
- 升级默认保留已有配置。检测到路径冲突、重复插件条目、YAML 别名或合并键时停止写入。
- 回滚前核对备份归属、完整性与目标状态。安装后的状态登记不再接纳未知的配置改动，只允许登记与本次插件依赖匹配的 pnpm 锁文件。
- 保留旧版的演示数据、截图、文档工具和预算测试。新增安装安全回归测试，路径测试使用当前系统的路径规则。

[验证结果与边界](STATUS.md) · [从原有记忆目录恢复](DISASTER_RECOVERY.md)

以下为公开版本定稿前的历史记录，版本和测试数均以当时为准。

## 2.4.0-2c4.0 — RC3（第二轮独立审查后修订）

RC3 只处理第二轮独立审查提出的问题，不改变配置默认值与记忆算法，不扩展功能；保留 RC1、RC2 与全部既有目录。

**安装器 YAML 配置识别**

- 引入并锁定 `yaml@2.9.1` 依赖，重写 `install/configure-profile.mjs` 的 YAML 识别与合并为基于 YAML Document/AST 的可靠方案。
- 支持 id 使用单/双引号、id 后行内注释、UTF-8 BOM、`name` 写在 `id` 前面以及其他键顺序；识别后确保本插件只有一个有效条目。
- 只修改 `dsh-memory-feiyu` 条目；其他插件的配置、注释、格式与自定义值尽量原样保留；`!!js` 等标签只作为不执行的文本节点保留。
- 解析失败、重复条目、嵌套条目或本插件条目含自定义标签时直接停止，不追加新条目、不写文件。
- 新增 `test/installer-yaml.test.js`。

**回滚安全**

- 备份必须创建在全新目录；已存在的备份目录一律拒绝（不覆盖旧备份）。
- 备份元数据在全部文件复制并校验后最后写入，记录 `complete`、安装标识 `installId`、所属 profile 及每个文件 SHA-256；不完整备份不能恢复。
- 恢复前完成全部校验：备份存在、`meta.json` 完整、安装标识、所属 profile、文件集合、每个备份文件 SHA-256、目标文件状态（原始状态或本次安装记录的状态）。全部校验通过前不写任何目标文件。
- 记录本次安装正常产生的配置/锁文件状态（`--record-state`），使正常安装失败仍可自动回滚；目标被外部修改时停止自动恢复并保留备份。
- `install.ps1` 只在本次安装的完整备份（`complete=true` 且 `installId` 匹配）存在时自动恢复；任何失败、备份不存在或校验失败使恢复命令返回非零退出码。
- 无配置变化时仍创建备份，确保后续 `pnpm install` 可能修改的锁文件有回滚副本。
- 新增 `test/installer-rollback-safety.test.js`。

**灾难恢复文档**

- 修正 `DISASTER_RECOVERY.md` 第 3.4 节：恢复时优先在首次安装命令直接显式指定 `-MemoryDir`/`-GlobalMemoryDir`，避免重复配置；并说明与路径冲突确认机制（`-KeepExistingPaths` / `-ConfirmOverwrite`）的一致性。
- 更新 `INSTALL.md`、`INSTALL_FOR_DSH.md` 的备份/恢复与 YAML 识别说明。

**测试覆盖**

- 保留 RC2 已修正的七项测试。
- 新增 `test/full-snapshot-sequence.test.js`：通过连续 12 次上下文压缩恢复，验证每次完整快照的内容、同步状态与同一压缩不重复注入，超过旧 8 次累计限制仍可注入。

**其他**

- 仅新增 `yaml@2.9.1` 依赖并更新 `pnpm-lock.yaml` 与依赖清单；未改动记忆算法、配置默认值或提示词。
- 按第二轮审查确认，不加自定义过滤词配置、不恢复私人关键词；保留 RC2 的通用化筛选方案。
- 重新生成报告、`MANIFEST.json`、`REPORTS/FILE_MANIFEST.sha256` 与独立 RC3 ZIP；RC1、RC2 ZIP 保留不动。

## 2.4.0-2c4.0 — RC2（独立审查后修订）

RC2 只处理第一轮独立审查提出的问题，不改变生产配置默认值，不扩展功能；保留 RC1 与全部既有目录。

**隐私二次脱敏**

- 按自然语言审查（不只依赖正则）重写测试中的私人背景材料；点名的 8 个测试文件及全仓库其他测试中的同类残留全部替换为无关虚构内容（海边旧书装订学徒、薄荷盆栽、浅木色与黄铜小件等）。
- 示例助手外观改为通用虚构物体（黄铜台灯）；同步更新 `persona.test.js` 断言。
- 算法所需的通用分类关键词（学科、考试、兴趣、交易、出图等）保留，不按私人主题误删。
- 提示词中的私人领域分区示例通用化为“长期关注的领域”；提示词结构、约束条数与算法不变。

**安装器与恢复安全**

- `install/configure-profile.mjs` 重写配置合并逻辑：全新安装写完整默认配置；升级默认保留已有值与自定义参数、只补齐缺失新键；工作区/记忆路径冲突默认停止并列出差异；`--keep-existing-paths` 保留旧路径；`--confirm-overwrite` 展示完整差异后一次性确认覆盖；写入前生成 profile 回滚副本，失败自动恢复；`--restore` 可手动恢复；不创建/迁移/删除记忆。
- `install/install.ps1` 接入上述流程，新增 `-MemoryDir`、`-GlobalMemoryDir`、`-KeepExistingPaths`、`-ConfirmOverwrite`；安装失败自动恢复 profile 配置；不再为记忆目录执行任何建目录/删除动作。
- 新增 `test/installer-profile.test.js`、`test/installer-rollback.test.js`。

**只读检查**

- `scripts/repair-summary-index.mjs` 未加 `--apply` 时不再调用 `store.init()`，直接对现有目录做只读检查，不创建/修改任何文件；`--apply` 才初始化并修复。
- 新增 `test/repair-summary-index-readonly.test.js`（目录树与文件哈希前后完全一致）。

**渠道权限**

- `memory_taxonomy` 只有纯静态 `tree` 操作免渠道验证；`coverage` / `assign` / `classify` 走普通记忆工具的渠道授权。
- 新增 `lib/channel-guard.js` 的 `isChannelFreeToolCall()`；`test/taxonomy-channel.test.js` 覆盖允许、拒绝、拒绝后无写入。

**原有七项失败测试**

- 逐项对照现有设计（空会话延迟注入、增量同步优先、删除/归档失效通知、长期摘要动态预算与保留优先、`PROFILE_PROMPT_VERSION = 3`）后确认均为过期测试预期，不是真实功能缺陷；未修改任何正常算法或旧限制。
- 更新 `cross-session-sync`、`fixes-222`、`full-snapshot-unlimited`、`index`、`long-term-curator`（两处）、`sync-structural` 的断言与边界测试到当前设计。

**其他**

- `/state` 的 `version` 改为读取 `package.json`（当前 `2.4.0-2c4.0`）；`test/v2-routes.test.js` 同步断言。
- `README`、`ARCHITECTURE`、`INSTALL`、`INSTALL_FOR_DSH`、`DISASTER_RECOVERY`、`docs/configuration.md` 与全部报告、清单、哈希重新生成。

## 2.4.0-2c4.0 — RC1 公开发布候选

本候选从当前生产环境实际加载的插件源码与实际生效配置制作，目标是完整复现功能，不做轻量化或功能精简。

**发布工程**

- 增加 `install/install.ps1`：一键安装插件依赖、profile 注册/配置、向量运行环境与运行时自检。
- 增加 `install/install-embedding.ps1`：下载并校验 Python 3.12.8 embeddable、固定版本 wheel、embedding worker 与 BGE-M3 ONNX INT8 模型；支持 `-ModelDir` / `-WheelDir` 离线安装。
- 增加 `install/model-manifest.json`、`install/runtime-manifest.json`、`install/wheel-manifest.json`：模型/运行时/依赖的版本、URL、字节数与 SHA-256。
- 增加 `install/config.template.yml` 与 `cordis.patch.yml`：以生产生效值为基线，工作区路径改为通用占位；`assistedEnabled` 保持 false、`assistedShadow` 保持 true。
- 增加 `install/configure-profile.mjs`、`install/verify-embedding.mjs`、安装与灾难恢复文档、DSH 自动安装指南。
- 增加完整测试/隐私/配置对照报告与机器可读 `MANIFEST.json`。

**脱敏与可移植性**

- 清除源码、测试、脚本、配置、文档中的真实机器路径、真实用户名和私人称呼；示例使用虚构用户「阿澈」与虚构助手「小满」。
- `lib/config.js` 的 embedding Python / worker / model 路径改为从插件根目录自动解析，并允许配置字段与 `DSH_MEMORY_EMBEDDING_*` 环境变量覆盖。
- `lib/embedding/client.js` 启动 worker 时传入 `FEIYU_EMBED_MODEL_DIR`，使显式配置的模型目录真正生效；这是可重新部署所必需的接线修正。
- `lib/client.js` 删除硬编码记忆绝对路径与默认工作区；Host 状态不可用时退回工作区相对文件路径，拿不到 `privateWorkspace` 时只读。
- `embed_worker.py` 的默认模型目录改为相对插件根解析，保留 `FEIYU_EMBED_MODEL_DIR` 覆盖；不再包含机器特定路径。
- 维护脚本的默认路径改为当前工作区、`DSH_HOME` 或环境变量；`scripts/account-llm.mjs` 不再写死 DSH 安装/凭据路径。
- 高风险脚本不自动执行，相关路径由参数或环境变量提供。

**保留的既有行为**

- 所有记忆分层、Curator、Dreaming、Deep、共同回忆录、分类/生命周期/纠错/遗忘/回滚、上下注入、压缩恢复、跨会话同步、写入保护、设置页和诊断工具保留。
- 长期摘要动态预算、删除保护、锁定块、版本历史、墓碑与渠道白名单保留。
- 既有算法、提示词结构、调度阈值与生产配置值保留；仅替换私人称呼/路径。
- 已知既有缺陷未擅自修复；测试失败项记录在 `REPORTS/TEST_REPORT.md`。

**许可证与发布**

- 沿用公开仓库 2.0.2 的 MIT 许可证；移除 npm 的 `private` 标记，但本次不执行 npm 发布，也不上传 GitHub。

## 2C-4 / 2.4.0 内部迭代

- 历史重建：`rebuild-history.mjs`、`rebuild-core.js` 支持会话分块、证据校验、脱敏、断点续跑与独立输出；实时模型需显式 `--live`。
- 设置页增加历史重建状态、Deep/Dreaming/向量/检索/渠道/运行诊断等展示。
- 长期综合继续使用动态预算与写入保护；保持已删除内容清洗、锁定块与版本保护。

## 2C-3 / 2.3.x 内部迭代

- 模型辅助检索接线：`assistedEnabled` 默认关闭；支持 shadow 观察，不改变正式注入与正式后台渠道。
- 本地语义检索：Python embedding worker、BGE-M3 ONNX INT8、向量索引、混合检索、自动召回与向量诊断；不可用时降级关键词。
- 长文本完整分块与索引重建一致性；移除 40 块/增量 4 块静默上限。
- `memory_lookup` 统一检索；检索元数据日志与轮转。

## 2.2 内部迭代

- 统一检索与每轮主动召回：覆盖长期摘要、活跃记忆、冷库、共同回忆录、浮动核心与关联链。
- 模型渠道隔离：后台记忆任务只走 `deepseek-account`；主聊天渠道不匹配时拒绝注入/返回私人正文。
- 增量优先注入、压缩后重注入、同轮合并与跨会话同步；检索预算、去重与历史意图倍率。

## 2.1 内部迭代

- 深度记忆：增量提取、周期整合、事实/推断区分、纠错与失效。
- 共同回忆录、分类体系、生命周期、相关性召回与历史回溯。
- 现有短期/长期记忆核心保持不变，Deep 作为附加层。

## 2.0.2 — 公开版本基线

- 默认关闭模型窗口比例预算（`contextBudgetRatio` / `contextBudgetHardRatio` 为 0）。
- 公开仓库脱敏：移除真实工作区路径、用户名、私人人设；使用虚构演示数据；补充 MIT 许可证与发布文档。
- 修复长期合成截断写入、同轮多次写入重复注入、索引注入预算为 0 的边界。

## 2.0.0 — v2 记忆结构

- 有效命中、活跃度保护、浮动核心、Dreaming、冷库 Archive。
- 取消会话累计注入次数上限；设置页扩展。

更早的 1.x 记忆分层与版本、回滚能力保留在当前代码与历史版本中。
