# 灾难恢复指南

目标：在机器损坏、profile 丢失或插件迁移时，把 `dsh-memory-feiyu` 的记忆和运行环境恢复到一个**新的、隔离的**位置。所有步骤默认不删除、不覆盖既有目录；若目标路径已存在，先停下来确认。

## 1. 需要保留的东西

| 内容 | 位置 | 是否必须 |
|---|---|---|
| 记忆库 | 配置的 `memoryDir`（默认 `<workspace>\.dsh\memories-feiyu`） | **必须** |
| 插件源码 | 对应版本的仓库/源码 ZIP | **必须** |
| profile 配置 | `<DSH_HOME>\profiles\<profile>\cordis.patch.yml`（`dsh-memory-feiyu` 条目） | **必须** |
| profile 依赖清单 | `<DSH_HOME>\profiles\<profile>\package.json`、`pnpm-lock.yaml` | 建议 |
| 向量运行环境 | `runtime\embedding\` | 可重装 |
| BGE-M3 模型 | `models\embedding\bge-m3-onnx-int8\` | 可重新下载，也可离线复制 |
| DeepSeek 账号登录 | DSH 自己的账号机制 | 不在本插件/本包内；恢复后由用户在 DSH 中登录 |

**不要把真实凭据、完整聊天记录或生产记忆库提交到 Git 或公开发布包。** 备份应加密保存，并按最小权限管理。

## 2. 备份（事故前）

1. 停止 DSH，或至少停止会写记忆的 DSH 实例；同一 `memoryDir` 只应由一个 DSH 实例写入。
2. 完整复制 `memoryDir`（含 `archive/`、`summary_history/`、`dream/log/`、`vectors/`、`state.json` 等）。不要只复制 Markdown 正文。
3. 保存 `cordis.patch.yml` 中本插件条目、profile 的 `package.json` 与版本信息。
4. 记录版本 `2.4.0` 与源码来源（GitHub tag/commit 或 ZIP SHA-256）。
5. 建议在独立目录做一次恢复演练：只读打开，不指向生产 profile。

## 3. 恢复顺序（推荐）

### 3.1 准备新环境

1. 安装 DSH 与 Node/pnpm；
2. 准备 一个**新的**工作区目录与新的 DSH profile；
3. 准备源码：优先使用与备份相同内部版本的发布包；解压/克隆到一个新目录，不要覆盖已有仓库。

如果要把恢复结果先验证，不要直接修改正在使用的生产 profile：新建独立 `DSH_HOME` 与 profile，在独立端口启动。

### 3.2 恢复记忆库

1. 从备份中复制整个 `memoryDir` 到新位置。保持文件名、子目录、换行与编码不变；
2. 先复制到一个**尚未存在**的目标目录，或确认目标为空；不要用删除已有目录的方式“腾位置”；
3. 检查 `raw_memories.md`、`memory_summary.md`、`state.json`、`summary_history/index.json` 存在；
4. 暂不手改 `vectors/`。向量索引属于派生数据，丢失或损坏时优先让插件按当前记忆重建/对账；不要用旧向量覆盖不匹配的正文。

建议先计算并保存恢复前后关键文件的 SHA-256。

### 3.3 安装插件与向量环境

```powershell
# 在插件仓库根目录执行；Workspace 指向新工作区，Profile 指向新/已确认的 profile
# 恢复后的记忆目录建议在首次安装时就通过 -MemoryDir 显式指定
powershell -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1 `
  -Workspace "C:\recovery-workspace" `
  -Profile "recovery" `
  -DshHome "$env:USERPROFILE\.dsh" `
  -MemoryDir "D:\restore\memories-feiyu" `
  -GlobalMemoryDir "D:\restore\memories-feiyu\global"
```

默认完整安装 Node 依赖、Python、worker 与模型。若已有通过校验的模型目录，可加：

```powershell
-ModelDir "D:\models\bge-m3-onnx-int8"
```

安装器的 `install-embedding.ps1` 只创建/校验运行环境与模型文件；不会删除已有记忆目录。若恢复后的 `memoryDir` 已存在且有记忆，`install.ps1` 默认恢复/保留已有路径与配置，不会创建、迁移、合并或清空记忆；路径不一致时会停止并要求明确选择 `-KeepExistingPaths` 或带新路径的 `-ConfirmOverwrite`。

### 3.4 确认恢复的记忆目录

推荐在 **3.3 的首次安装命令中直接显式传入** `-MemoryDir`（必要时同时传 `-GlobalMemoryDir`），这样 profile 的 `cordis.patch.yml` 一次性指向恢复后的记忆目录，无需二次修改配置。若恢复的记忆位于默认位置 `<workspace>\.dsh\memories-feiyu`，可省略 `-MemoryDir`。

如果安装时没有指定、或之后需要把已有的 `dsh-memory-feiyu` 配置改指向另一个记忆目录，同样遵循路径冲突确认机制：

- 目标 profile 中已有 `dsh-memory-feiyu` 配置且路径与本次传入的 `-Workspace` / `-MemoryDir` / `-GlobalMemoryDir` 不一致时，安装器默认停止并列出差异，不会修改文件；
- 保留原路径继续：加 `-KeepExistingPaths`；
- 确认按新路径覆盖：先用全新备份保护配置，再显式给出新的 `-Workspace`、`-MemoryDir`（必要时 `-GlobalMemoryDir`）和 `-ConfirmOverwrite`；
- 若只更换工作区却未给出新的 `-MemoryDir`，安装器会停止；它不会自动迁移、合并、清空或删除记忆。

```powershell
# 仅在需要修改已有 profile 的指向时使用：显式新路径 + 确认覆盖
powershell -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1 `
  -Workspace "C:\recovery-workspace" `
  -Profile "recovery" `
  -DshHome "$env:USERPROFILE\.dsh" `
  -MemoryDir "D:\restore\memories-feiyu" `
  -GlobalMemoryDir "D:\restore\memories-feiyu\global" `
  -ConfirmOverwrite
```

确认 `privateWorkspace` 是你希望允许访问记忆的工作区；不要把无关工作区包含进去。

### 3.5 校验

```powershell
# 向量运行环境
node .\install\verify-embedding.mjs

# 长期版本索引真正只读检查（不加 --apply：不调用 store.init，不创建/修改任何文件）
node .\scripts\repair-summary-index.mjs --memory-dir "D:\restore\memories-feiyu"
```

- 若只读检查报告索引不一致，先保留输出与备份，再在**独立副本**上执行带 `--apply` 的修复；
- 若 `state.json` 损坏，插件会把损坏文件隔离并尝试从 `state.json.bak` 恢复；不要手动覆盖恢复文件；
- 若 `raw_memories.md` 有坏块，插件会隔离到 `corrupt/` 并在 `parse-diagnostics.json` 记录，不静默丢失。

启动独立 DSH 实例查看日志与 `设置 → 记忆`。确认短期、长期、浮动核心、冷库、回忆录、Deep/Dreaming 状态和向量状态正常，再考虑切换主 profile。

### 3.6 切换与回归

1. 停止旧 DSH；
2. 将恢复后的 profile/工作区切换到日常使用；
3. 登录 DeepSeek 账号（DSH 自身机制），确认记忆后台模型路由可用；
4. 用**虚构数据**检查：`memory_status`、一次检索、一次写入、一次设置页读取；
5. 不要立即运行历史重建或迁移脚本。

## 4. 哪些脚本需要人工确认

以下脚本均不会在安装/启动测试中自动运行；恢复时也应按需手动运行，并先备份/先 dry-run：

| 脚本 | 风险 | 默认行为 |
|---|---|---|
| `scripts/rebuild-history.mjs` | 读取会话、`--live` 调用真实模型、输出大目录 | 不启动，必须给出输出目录 |
| `scripts/deep-backfill.mjs` | 写 `deepmem.json`、回忆录、历史记忆 | 需显式 `--dry-run` 或分批运行 |
| `scripts/migrate-cursors.mjs` | 修改游标 | 默认 dry-run，`--apply` 才写 |
| `scripts/repair-summary-index.mjs` | 修索引 | 默认只读，`--apply` 才写 |
| `scripts/deploy-2c41.mjs` | 生产部署/切换 | 默认不运行，路径由环境变量提供 |
| `scripts/evaluate-*.mjs` / `eval-retrieval.mjs` | 评测；部分需真实模型 | 仅在明确执行时运行 |

## 5. 无法恢复或部分恢复时

- **只恢复 Markdown 记忆正文**：可以导入新的空记忆目录；索引、状态与版本会按当前源码重建/重建索引，但不是“原样恢复”，应如实记录；
- **丢失 `vectors/`**：优先让插件重建；不要用旧索引配新正文；
- **丢失 `summary_history/index.json`**：在独立副本上运行只读检查，再决定是否 `--apply`；
- **丢失 profile**：用 `install/configure-profile.mjs` 重新生成；保留原工作区、记忆目录和版本信息；
- **历史版本源码不可得**：使用版本 `2.4.0` 前先做副本测试，不要直接在生产 profile 上试运行；记录版本差异。

## 6. 恢复后不要做的事

- 不要运行历史重建或深度回填来“补全”刚恢复的数据；
- 不要为了清空测试数据删除生产 `memoryDir`；
- 不要把备份目录直接链接给恢复后的 profile（先复制到独立目录并校验）；
- 不要把真实记忆/凭据放进公开仓库或公开发布包。
