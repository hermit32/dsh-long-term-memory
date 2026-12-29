# RC2 变更摘要（第一轮独立审查问题处理）

本文件只记录 RC2 相对 RC1 的处理结果，不重述脱敏前的私人原文、真实用户名或私人路径。内部版本保持 `2.4.0-2c4.0`，RC2 仅为候选包标识。

## 1. 二次隐私脱敏（自然语言审查）

- 逐文件人工审查全部测试、示例、提示词与文档，重点为审查点名的 8 个测试文件。
- 将带私人背景的测试材料**完整重写为无关虚构场景**，不是只换名字/性别/称呼；保持测试目的、断言强度、分类、数量与阈值语义。
- 全仓库其他测试中的同类私人主题一并清理；算法需要的通用分类关键词保留。
- 提示词中的私人领域分区与示例改为通用表述（“长期关注的领域”等），结构与约束不变。
- 虚构示例助手外观改为中性虚构物体（黄铜台灯）。`examples/demo-memory/` 为公开 2.0.2 遗留的虚构演示数据，非真实数据。
- 详细逐文件范围见 `REPORTS/SANITIZATION_CHANGELOG.md` 第 0 节。

## 2. 安装器与恢复安全

新增/改进：

- `install/configure-profile.mjs`
  - 全新安装写完整模板配置；
  - 升级默认保留已有配置值与自定义参数、只补齐缺失键；
  - 工作区/记忆/全局路径冲突时默认停止并列出差异；
  - `--keep-existing-paths`：保留现有路径继续升级；
  - `--confirm-overwrite`：打印完整差异后一次性按模板覆盖本插件条目；
  - 改变工作区但未显式给出新 `--memory-dir` 时停止（不迁移记忆）；
  - 写入前备份 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml` 到 `.memory-install-backups/`；
  - 任一步失败可自动恢复，亦支持 `--restore --profile-dir <P> --backup-dir <B>` 手动恢复；
  - 不创建、迁移、合并、清空或删除任何记忆目录。
- `install/install.ps1`
  - 增加 `-MemoryDir`、`-GlobalMemoryDir`、`-KeepExistingPaths`、`-ConfirmOverwrite`；
  - 不再在安装开始时就创建记忆目录；
  - 配置写入后（profile 依赖/向量安装）任一步失败自动恢复 profile 配置；
  - `-ConfirmOverwrite` 为专用覆盖确认参数（未使用含义模糊的通用 `-Force`）。
- 回归测试：`test/installer-profile.test.js`（6 项）、`test/installer-rollback.test.js`（1 项）。

## 3. `repair-summary-index.mjs` 真正只读

- 未指定 `--apply` 时不再调用 `store.init()`，直接对现有 `summary_history` 做只读检查，不创建/修改任何目录或文件。
- 只有 `--apply` 才初始化并修复索引。
- 回归测试：`test/repair-summary-index-readonly.test.js`（3 项，含检查前后目录树与文件哈希完全一致、缺失索引时不会补写文件、空目录不落盘）。

## 4. 渠道权限（`memory_taxonomy`）

- 只有 `memory_taxonomy` 的纯静态 `tree` 操作免渠道验证。
- `coverage`、`assign`、`classify` 与普通记忆工具一样走渠道授权；非授权渠道返回统一提示且不写入。
- 新增 `isChannelFreeToolCall(toolName, args)`；`CHANNEL_FREE_TOOLS` 不再把整个工具列为免验证。
- 回归测试：`test/taxonomy-channel.test.js`（授权允许、非授权拒绝、拒绝后无写入）。

## 5. 七项失败测试复核

逐项对照当前源码与设计后确认：**全部属于过期测试预期，不是功能缺陷**。未修改正常算法、未恢复旧限制。处理结果：

| # | 测试 | 结论 | 当前设计 | RC2 测试更新 |
|---|---|---|---|---|
| 1 | `cross-session-sync.test.js` | 过期 | 无真实对话的空会话不接收后台广播；下一次请求前 `pre-step` 兜底完整快照，之后增量 | 断言空会话不广播、pre-step 收到完整快照，后续增量通知 |
| 2 | `fixes-222.test.js` #7 | 过期 | 首轮完整快照；新增/摘要更新/删除失效通知都走增量（增量无法表达才完整快照） | 断言快照 1 次、增量 3 次，删除步骤为 `update` 且已注入 |
| 3 | `full-snapshot-unlimited.test.js` | 过期 | 无累计次数上限，但常规变化走增量优先；删除属于“增量失效通知”而非强制全量 | 断言 12 次变化全部同步，首轮快照、其余增量，仍无累计上限 |
| 4 | `index.test.js` | 过期 | 长期摘要动态预算/保留优先：不再用旧 12KB/14KB 上限截断；仍受模型上下文硬预算保护，全局摘要优先 | 断言旧 14000B 上限退出、受上下文预算约束、截断提示为“模型上下文预算” |
| 5 | `long-term-curator.test.js`（候选/编号） | 过期 | 保留优先：当前长期记忆底稿完整带入（包括工具链旧内容）；新增/变更段仅人物候选，正文不出现 mem- 编号（注释中可保留引用） | 断言底稿仍含旧工具链文本、变更段不含它、可见文本不含 mem- |
| 6 | `long-term-curator.test.js`（profileVersion） | 过期 | `PROFILE_PROMPT_VERSION = 3` | 断言迁移后为 `PROFILE_PROMPT_VERSION`（且常量=3） |
| 7 | `sync-structural.test.js` | 过期 | 删除/批量变化走增量失效通知，不依赖 `fullSyncOnDelete` 强制整份快照（该键保留兼容） | 断言增量同步含失效通知、不存在被删正文、首轮后均增量 |

## 6. `/state` 版本

- `lib/index.js` 的 `/state` 响应 `version` 改为读取 `package.json`（已有 `PACKAGE_VERSION` 常量）。
- 隔离实例实测返回 `2.4.0-2c4.0`；`test/v2-routes.test.js` 改为从 `package.json` 读取版本断言。

## 7. 其他

- `README.md`、`ARCHITECTURE.md`、`docs/configuration.md`、`INSTALL.md`、`INSTALL_FOR_DSH.md`、`DISASTER_RECOVERY.md`、`CHANGELOG.md` 已同步 RC2 行为。
- 重新生成报告、`MANIFEST.json`、`REPORTS/FILE_MANIFEST.sha256` 与 RC2 ZIP；保留 RC1 ZIP 不动。
- 过程中曾因 PowerShell 内置只读变量 `$HOME` 的重赋值失败，误在用户主目录下创建了一个空白测试 profile 目录；已立即删除该误建目录，未触及任何生产 profile 或 `.dsh/profiles`。随后隔离 profile 改在实验室 `dsh-home` 下创建并验证。

## 8. 未做/未验证

- 未调用真实付费模型；
- 未在生产记忆上做恢复演练；
- 未在非 Windows 平台验证安装；
- 未上传 GitHub、未修改生产环境与原始工作区。
