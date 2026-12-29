# 脱敏修改清单

本清单按文件汇总。为遵守隐私要求，不重述脱敏前的私人原文、真实用户名、真实工作区名或私人记忆目录名。所有“路径/称呼替换”均指把私有值替换为中性占位、自动解析路径或虚构示例（阿澈/小满）。

## RC3 说明

RC3 未新增或修改脱敏内容：按第二轮审查决定，不实现自定义过滤词配置、不恢复私人关键词，保留 RC2 的通用化筛选与自然语言脱敏结果。RC3 仅调整安装器（YAML 解析、备份/恢复安全）、灾难恢复文档与测试；新增的 `yaml@2.9.1` 为安装期依赖，不涉及私人数据。

## 0. RC2 二次脱敏（自然语言审查）

RC1 的通用正则扫描未覆盖自然语言中的私人经历、角色与偏好主题。RC2 对全部测试、示例、提示词、文档做了逐文件人工审查，将带私人背景的材料**完整重写为与用户无关的虚构场景**（海边旧书装订学徒、薄荷盆栽、浅木色与黄铜小件、旧词典、黄铜台灯等），不是只换人名、性别或称呼。

| 范围 | RC2 修改 |
|---|---|
| `test/deep-backfill.test.js`、`test/deep-integration.test.js`、`test/retrieval.test.js`、`test/deepmem.test.js`、`test/dreaming.test.js`、`test/dreaming-2.0.4.test.js`、`test/dreaming-resilience.test.js`、`test/hit-tracking.test.js` | 涉及个人经历、角色形象与偏好的私人背景全部替换为无关虚构内容；保持原测试目的、断言强度、分类、数量、阈值语义 |
| 其余测试文件（`assisted-*`、`auto-recall`、`channel-isolation`、`compensation`、`core`、`eval-and-log`、`first-turn-232`、`embedding-230`、`fixes-222`、`lifecycle`、`long-term-curator`、`memoir`、`migration`、`rebuild-2c4`、`recall-fixtures`、`route`、`taxonomy`、`unified-search`、`v2-injection`、`v2-routes` 等） | 全仓库再次审查，把残留的私人主题、私人角色、私人偏好等替换为虚构内容（薄荷、旧书、手工、黄铜等）；算法所需的通用分类关键词（学科、考试、兴趣、交易、出图等）保留 |
| `lib/curator.js` 长期合成提示词 | 私人领域分区名与其中具体的私人领域示例改为“长期关注的领域”等通用表述；`PROFILE_EXCLUDE_*` 中只属于私人工具/技能的名称移除，通用排除词（工具链/交易/持仓等）保留 |
| `examples/AGENTS.example.md`、`examples/PERSONA.example.md`、`test/persona.test.js` | 虚构助手外观由角色化描述改为中性虚构物体（黄铜台灯、墨绿色灯罩）；断言同步更新 |
| 新增 `REPORTS/RC2_CHANGE_SUMMARY.md` | RC2 审查问题、处理结果与测试复核的汇总（不重述原始私人内容） |

## 1. 功能逻辑与提示词（`lib/`，RC1）

| 文件 | 修改 | 功能/行为影响 |
|---|---|---|
| `lib/config.js` | 增加 `PLUGIN_ROOT` 与 embedding 默认路径解析；移除硬编码生产路径；工作区示例注释改为通用路径 | 默认 Python/worker/模型位置改为相对插件根；可用配置或 `DSH_MEMORY_EMBEDDING_*` 覆盖。预算算法、校验规则不变 |
| `lib/embedding/client.js` | 默认路径引用 `DEFAULT_CONFIG`；启动 worker 时传入 `FEIYU_EMBED_MODEL_DIR` | **可移植性必需修正**：显式 `embeddingModelDir` 现在会真正传给 worker；推理、队列、熔断、超时逻辑不变 |
| `lib/client.js` | 移除硬编码记忆绝对目录与默认工作区；只读提示/路径说明不再包含私有路径；Host 不可用时使用工作区相对路径 | 页面工作区判断仍以 Host 返回值为准；拿不到时只读；UI 功能未删减 |
| `lib/channel-guard.js` | 注释中的私人称呼改为“用户/私人记忆” | 无逻辑变化 |
| `lib/curator.js` | 两阶段提示词、错误信息、注释中的私人称呼改为“用户/本工作区/私人工作区”；长期档案标题改为通用表述 | 提示词字段、约束条数、阶段划分、算法不变 |
| `lib/dreaming.js` | Dreaming 提示词的身份表述去除私人称呼 | 约束、JSON 结构、CAS/快照/回滚不变 |
| `lib/deepmem.js` | 提示词与转录标签改为“用户/助手”；注释改为通用表述 | 抽取字段、证据校验、推理强度、调度不变 |
| `lib/injection.js` | 快照标题/规则/人设文件名改为“私人工作区”与 `PERSONA.md` | 注入结构、预算、去重、增量逻辑不变 |
| `lib/rebuild-core.js` | 历史重建提示词与转录标签改为“用户/助手” | 会话读取、分块、证据校验、脱敏逻辑不变 |
| `lib/core.js` | 错误信息“私人删除”改为“用户删除” | 逻辑不变 |
| `lib/store.js` | 错误信息/注释中的“私人”改为“用户” | 逻辑不变 |
| `lib/feiyu.js` | 长期摘要标题改为“私人工作区长期记忆摘要” | 逻辑不变 |
| `lib/index.js` | 工具描述、错误信息中的私人称呼/工作区名改为通用表述 | 工具名称、参数、权限与逻辑不变 |
| `lib/taxonomy.js` | 分类说明改为“用户”；关系关键词中的私人称呼替换为虚构示例“小满/阿澈” | 分类树、分类推断逻辑不变；示例关键词替换为虚构角色 |
| `lib/unified.js` | 检索提示中的“私人当前说法”改为“用户当前说法” | 打分、去重、排序逻辑不变 |
| `lib/types/index.d.ts` | 注释中的称呼改为“用户” | 类型声明不变 |
| `lib/embedding/embed_worker.py`（源码在 `install/embedding/`） | 默认模型目录由硬编码改为相对插件根解析；保留 `FEIYU_EMBED_MODEL_DIR` 覆盖 | 模型加载/编码/池化/校验逻辑不变；不监听端口、不联网 |

**未变的既有算法与阈值**：分层存储、Curator、Dreaming、Deep、检索/向量融合、自动召回、注入、压缩恢复、跨会话同步、分类/生命周期、删除/锁定/回滚/墓碑、调度与容量参数。完整配置与生产对照见 `FEATURE_CONFIG_MATRIX.md`。

## 2. 配置、脚本与安装（`scripts/`、`install/`、根配置）

| 文件 | 修改 | 功能/行为影响 |
|---|---|---|
| `cordis.patch.yml` | 由生产实际生效值重新生成（158 键，路径为通用占位；调整顺序/注释）；包含当前启用与关闭项 | 与生产 155 个非路径键一致；路径通用化；无默认功能被裁剪 |
| `install/config.template.yml` | 新增。完整配置的 profile 安装模板，三个路径占位符 | 安装器替换后写入 profile；其余值与生产一致 |
| `install/install.ps1` | 新增。完整安装入口：Node 依赖、profile 注册、profile 依赖、向量运行时 | 默认完整安装；不执行高风险脚本 |
| `install/install-embedding.ps1` | 新增。下载/校验 Python、pip、wheel、worker、模型；支持 `-ModelDir`/`-WheelDir` 离线安装 | 默认完整向量环境；不删除目录；哈希不符即停止 |
| `install/configure-profile.mjs` | 新增。写入 profile link 依赖、bundles、`cordis.patch.yml` 条目 | 保留其他 profile 配置；单条目替换/追加 |
| `install/verify-embedding.mjs` | 新增。worker health/info/embed/shutdown 自检 | 不调用真实模型，不输出正文 |
| `install/embedding/embed_worker.py` | 由生产 worker 脱敏而来；默认模型路径自动解析 | 协议与推理逻辑不变 |
| `install/model-manifest.json` | 新增。模型来源、revision、5 个文件 URL/大小/SHA-256 | 不包含模型权重 |
| `install/runtime-manifest.json` | 新增。Python 3.12.8 embeddable、pip 26.3.1 的固定来源与哈希 | 不包含运行时二进制 |
| `install/wheel-manifest.json` | 新增。25 个 Python wheel 的版本、URL、大小、SHA-256 | 不包含 wheel 文件 |
| `install/requirements-embedding.txt` | 新增。24 个运行时依赖的固定版本 + SHA-256 | pip 使用 `--require-hashes` 安装 |
| `scripts/account-llm.mjs` | DSH 安装路径与凭据文件路径改为 `DSH_ROOT`/`DSH_INSTALL_DIR`/`DSH_HOME` 自动解析；js-yaml 延迟加载 | 请求端点、协议、token 处理逻辑不变；不再写死个人路径 |
| `scripts/deep-backfill.mjs` | 默认会话/工作区/记忆目录改为 `DSH_HOME`、当前工作区或环境变量 | 回溯算法、断点、幂等、阈值不变 |
| `scripts/migrate-cursors.mjs` | 默认目录改为 `DSH_HOME`/当前工作区 | 迁移算法与 dry-run 默认不变 |
| `scripts/rebuild-history.mjs` | 默认会话/工作区/记忆目录改为自动解析；embedding 路径引用 `DEFAULT_CONFIG` | 重建算法、分块、断点不变；实时模型仍需显式 `--live` |
| `scripts/deploy-2c41.mjs` | 生产/实验室/部署路径改为环境变量或当前工作区；移除固定验收输出路径 | 备份/staging/drill/deploy/verify 流程保留；默认不执行 |
| `scripts/evaluate-capacity.mjs` | 评估输入/输出/模型路径改为参数、环境变量或当前工作区；模型路径引用 `DEFAULT_CONFIG` | 评估计算不变；旧内部实验目录不再写死 |
| `scripts/evaluate-joint-retrieval.mjs` | 同上 | 联合检索评估逻辑不变 |
| `scripts/evaluate-retrieval-v2.mjs` | 同上 | 多路径检索评估逻辑不变 |
| `scripts/generate-retrieval-set.mjs` | 默认路径改为当前工作区；不再引用旧重建目录 | 抽样与模型调用逻辑不变 |
| `scripts/repair-active-time.mjs` | 默认路径改为当前工作区；输出默认独立目录 | 时间修复逻辑不变 |
| `scripts/synthesize-v2.mjs` | 默认输入/输出/生产记忆路径改为当前工作区；提示词中的私人称呼通用化 | 总编辑逻辑不变 |
| `scripts/sim-snapshot.mjs` | 临时测试工作区名称改为虚构用户 | 模拟逻辑不变 |
| `scripts/repair-summary-index.mjs` | 注释中的示例路径改为中性 `C:\path` | 修复逻辑不变 |
| `icon.svg` | `aria-label` 从私人角色名改为“长期记忆图标” | 图形不变 |
| `locale/zh.json`、`locale/en.json` | 标题/描述改为“长期记忆”和“配置的私人工作区” | 文案改动，无逻辑 |
| `package.json` | 版本保留 `2.4.0-2c4.0`；移除 `private`；沿用公开仓库 2.0.2 的 MIT 许可证；补充 keywords/engines/files/scripts/repository；依赖与版本不变 | npm 元数据变化；不发布 npm、不上传 GitHub |
| `pnpm-lock.yaml` | 未改（与生产依赖声明一致） | — |
| `.gitignore` | 新增。排除依赖、运行期记忆/索引、向量运行时/模型、日志/缓存等 | 防止真实数据入库 |

## 3. 测试文件

共同变更：把测试使用的真实工作区/私人称呼/私人路径替换为 `C:\memory-workspace`、`阿澈`、`用户`、`助手`、虚构示例或临时目录；**没有降低断言强度、没有跳过测试、没有用宽松断言替换原断言**。

| 文件 | 脱敏内容 |
|---|---|
| `test/persona.test.js` | 重写为读取 `examples/AGENTS.example.md`、`examples/PERSONA.example.md` 与虚构演示库；不再依赖真实工作区的人设/记忆文件 |
| `test/manifest.test.js` | 配置预期更新为生产 2.4.0-2c4.0 的完整配置（路径/开关/向量/Assisted） |
| `test/isolation.test.js` | 工作区路径改为通用路径；保持同名前缀、大小写、越界测试 |
| `test/config-consistency.test.js`、`test/archive-recall.test.js`、`test/compensation.test.js`、`test/curator-apply.test.js`、`test/curator.test.js`、`test/deep-backfill.test.js`、`test/digest.test.js`、`test/dreaming.test.js`、`test/fixes-231.test.js` | 工作区/路径与称呼替换 |
| 其余测试文件 | 工作区/路径、测试数据称呼或预期字符串替换；未修改测试逻辑 |

完整测试文件变更名单：

```text
test/archive-recall.test.js
test/assisted-integration.test.js
test/auto-recall.test.js
test/channel-isolation.test.js
test/client.test.js
test/compaction-sync.test.js
test/compensation.test.js
test/config-consistency.test.js
test/core.test.js
test/cross-session-sync.test.js
test/curator.test.js
test/curator-apply.test.js
test/deep-backfill.test.js
test/deep-integration.test.js
test/deepmem.test.js
test/diagnostics-232.test.js
test/digest.test.js
test/dispose.test.js
test/dreaming.test.js
test/dreaming-2.0.4.test.js
test/dreaming-resilience.test.js
test/embedding-230.test.js
test/first-turn-232.test.js
test/fixes-222.test.js
test/fixes-231.test.js
test/forget.test.js
test/forget-tool.test.js
test/full-snapshot-unlimited.test.js
test/gating-route.test.js
test/guard-injection.test.js
test/helpers.js
test/hit-tracking.test.js
test/index.test.js
test/injection.test.js
test/injection-coalesce.test.js
test/isolation.test.js
test/lifecycle.test.js
test/long-session-sync.test.js
test/long-term.test.js
test/long-term-curator.test.js
test/manifest.test.js
test/memoir.test.js
test/migration.test.js
test/persona.test.js
test/plugin.test.js
test/rebuild-232.test.js
test/rebuild-2c4.test.js
test/recall-fixtures.js
test/recovery-232.test.js
test/restart-sync.test.js
test/retrieval.test.js
test/route.test.js
test/routes.test.js
test/search.test.js
test/snapshot.test.js
test/startup.test.js
test/store.test.js
test/sync-structural.test.js
test/task-overflow-deletion.test.js
test/taxonomy.test.js
test/trace-tool.test.js
test/trace-verification.test.js
test/update.test.js
test/v2-gpt-round.test.js
test/v2-helpers.js
test/v2-injection.test.js
test/v2-routes.test.js
```

## 4. 文档、示例与发布材料（新增/修改）

| 文件 | 说明 |
|---|---|
| `README.md` | 版本更新为 2.4.0-2c4.0；增加 2.4/2C-4 功能摘要、安装/配置/灾难恢复链接；预算表按生产配置更新；测试结果如实记录；删除内部实验路径 |
| `ARCHITECTURE.md` | 新增。按实际源码描述 Host/Client/模块/数据流/不变量/安全边界 |
| `INSTALL.md` | 新增。前置条件、一键完整安装、离线模型/Wheel、验证、常见问题、手动步骤 |
| `INSTALL_FOR_DSH.md` | 新增。供 DSH/AI 代理自动安装的逐步指南与禁止自动执行清单 |
| `DISASTER_RECOVERY.md` | 新增。备份/恢复顺序、独立演练、高风险脚本边界 |
| `CHANGELOG.md` | 新增。内部版本保留说明与 2.4.0-2c4.0 / 2C-4 / 2C-3 / 2.2 / 2.1 / 2.0.2 记录 |
| `SECURITY.md` | 新增。安全边界、已知边界、报告方式 |
| `docs/configuration.md` | 新增。完整配置键分组、生产值、自动路径、校验规则 |
| `LICENSE` | 沿用公开仓库 2.0.2 的 MIT 许可文本 |
| `THIRD_PARTY_NOTICES.md` | 新增。Node/Python/模型/DSH 依赖与许可证说明 |
| `UPSTREAM_LICENSE_NOTICE.md` | 由公开 2.0.2 版本更新内部版本号；保留上游来源与旧版本许可指引 |
| `docs/licenses/dsh-memory-MIT.txt` | 从公开仓库保留的上游 MIT 文本 |
| `examples/AGENTS.example.md` | 公开 2.0.2 的虚构示例，路径改为通用 `C:\memory-workspace` |
| `examples/PERSONA.example.md` | 新增虚构助手人设示例（小满），不进入记忆摘要 |
| `examples/demo-memory/` | 公开 2.0.2 的虚构演示记忆（阿澈/小满），用于演示和测试；非真实数据 |
| `install/`、`tests/` 下新增文件 | 安装器、运行时/依赖/模型清单、运行自检、公开发布隐私扫描与包完整性检查 |
| `REPORTS/` | 本报告、测试报告、隐私扫描报告、功能对照、审查指南、在线下载检查、文件清单 |
| `MANIFEST.json` | 机器可读清单：功能、配置键/值、依赖、测试摘要、文件哈希 |

## 5. 明确未做的事

- 未修改生产插件、生产记忆、desktop profile、原始工作区；
- 未删除任何既有目录（清理过一次误创建在实验室之外的临时空白 profile，见 `REPORTS/RC2_CHANGE_SUMMARY.md`）；
- 未自动运行历史重建、深度回填、游标迁移、生产部署或其他高风险脚本；
- 未上传或修改 GitHub 仓库；
- 未调用真实付费模型；
- RC2 未修改正常记忆算法；7 项 RC1 失败测试经复核为过期测试预期，已在 RC2 中更新为验证当前设计（详见 `REPORTS/TEST_REPORT.md`）。
