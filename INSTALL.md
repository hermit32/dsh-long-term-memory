# 安装与复现

本包按生产环境 2.4.0-2c4.0 的完整功能制作。默认安装**不裁剪功能、不跳过向量运行环境**：

- 插件源码与 Node 依赖（`pnpm install --frozen-lockfile`）；
- 当前生产生效的完整配置（`curate`、Dreaming、Deep、检索、向量等按生产配置启用；实验性 `assistedEnabled` 保持关闭）；
- Python 3.12.8 embeddable、embedding worker、固定版本且带 SHA-256 的 Python 依赖；
- BGE-M3 ONNX INT8 模型（下载 + 完整性校验，或指定已有模型目录离线安装）。

## 1. 前置条件

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10/11 x64（RC3 实测 Windows + Windows PowerShell 5.1） |
| DeepSeek Harness | 已安装，目标 profile 已存在 |
| Node.js | ≥ 22；RC3 实测 Node 26.15.1。DSH 自身对 Node 的要求更高时以 DSH 为准 |
| pnpm | 12.x（RC3 实测 12.30.1） |
| 磁盘 | 约 1.1 GB（Python、依赖、模型与临时下载缓存） |
| 网络 | 首次安装需要下载 Python、wheel 和模型；支持模型/Wheel 离线安装 |

目标 profile 不存在时，先用 DSH 初始化一个（或在 DSH Desktop 中启动过一次）：

```powershell
$env:DSH_HOME = "$env:USERPROFILE\.dsh"
dsh --profile memory-demo --from-default-profile web --help
```

`desktop` 是 DSH Desktop 自带 profile；命令行用户可把 `-Profile` 换成自己的 profile 名。

## 2. 获取源码

```powershell
git clone https://github.com/hermit32/dsh-long-term-memory.git C:\dsh-memory-feiyu
cd C:\dsh-memory-feiyu
```

也可以下载 GitHub 源码 ZIP，解压后进入包含 `package.json` 和 `install` 的目录。

## 3. 一键完整安装

在仓库根目录执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1 `
  -Workspace "C:\memory-workspace" `
  -Profile desktop
```

安装器默认执行以下步骤：

1. 校验 Node 与 pnpm；
2. 在插件目录执行 `pnpm install --frozen-lockfile`；
3. 将插件以 `link:` 方式注册到 profile，并把 `dsh-memory-feiyu` 加入 `dsh.profile.bundles`；
4. 全新安装时用 `install/config.template.yml` 写入完整配置（路径为用户传入值）；升级/重装时默认保留已有配置与路径，只补齐缺失的新配置键；
5. 写入 profile 前自动生成配置回滚副本；后续失败时会尝试通过校验后恢复原配置；
6. 在 profile 执行 `pnpm install --no-frozen-lockfile`；
7. 运行 `install/install-embedding.ps1`：Python、pip、依赖、worker、模型、运行时自检。

安装完成后需要**重启 DSH**，再打开 `设置 → 记忆`。第一次启用 Curator 只建立基线，不自动回填历史。

### 安装器参数

| 参数 | 说明 |
|---|---|
| `-Workspace` | 必填。私人工作区绝对路径，也是 `privateWorkspace` |
| `-Profile` | 目标 DSH profile，默认 `desktop` |
| `-DshHome` | DSH 数据目录，默认 `$env:DSH_HOME` 或 `%USERPROFILE%\.dsh` |
| `-PluginDir` | 插件源码目录，默认安装脚本上一级（仓库根） |
| `-MemoryDir` / `-GlobalMemoryDir` | 可选：显式指定记忆目录 / 全局摘要目录；默认 `<Workspace>\.dsh\memories-feiyu` 与其中的 `global` |
| `-KeepExistingPaths` | 升级时工作区/记忆路径冲突，保留现有路径并继续补齐缺失配置键 |
| `-ConfirmOverwrite` | 升级时展示完整配置差异后，按模板覆盖本插件配置（可同时指定新的路径参数）；未确认不会静默覆盖 |
| `-ModelDir` | 已有本地模型目录；指定后不下载模型，只做校验和复制 |
| `-WheelDir` | 已有 Python wheel 目录；指定后不下载 wheel |
| `-SkipEmbedding` | 跳过向量运行环境（仅用于调试；不是完整安装） |
| `-SkipNodeDeps` / `-SkipProfileDeps` | 跳过对应 pnpm 步骤（仅用于已手动处理依赖的情况） |

## 4. 离线安装模型 / Python 依赖

### 4.1 只离线安装模型

准备一个包含以下 5 个文件的目录：

```text
bge-m3-onnx-int8/
  model_int8.onnx
  tokenizer.json
  config.json
  tokenizer_config.json
  special_tokens_map.json
```

然后执行：

```powershell
.\install\install.ps1 -Workspace "C:\memory-workspace" -Profile desktop `
  -ModelDir "D:\models\bge-m3-onnx-int8"
```

安装器会按 `install/model-manifest.json` 校验每个文件的 SHA-256 与字节数，再复制到插件目录的 `models\embedding\bge-m3-onnx-int8`。校验失败立即停止。

### 4.2 同时离线安装 Python 依赖

`install/wheel-manifest.json` 列出 25 个 wheel（含 pip）的来源、版本与 SHA-256。先用有网机器下载这些文件，放到同一目录，再执行：

```powershell
.\install\install.ps1 -Workspace "C:\memory-workspace" -Profile desktop `
  -ModelDir "D:\models\bge-m3-onnx-int8" `
  -WheelDir "D:\wheels"
```

## 5. 安装内容与落盘位置

```text
<PLUGIN_DIR>/
  node_modules/                         Node 依赖（由 pnpm 生成，不进发布 ZIP）
  runtime/embedding/python/             Python 3.12.8 embeddable
  runtime/embedding/venv/Lib/site-packages/  Python 依赖
  runtime/embedding/worker/embed_worker.py   embedding worker
  models/embedding/bge-m3-onnx-int8/    模型文件
```

```text
<WORKSPACE>/
  .dsh/memories-feiyu/                  记忆目录（安装器不创建、不写入；插件首次运行时按需初始化）
```

profile 侧修改：

```text
<DSH_HOME>/profiles/<PROFILE>/package.json       依赖 + bundles
<DSH_HOME>/profiles/<PROFILE>/cordis.patch.yml   完整 dsh-memory-feiyu 配置
```

安装器不会复制生产记忆，不会执行历史重建、迁移、深度回填或部署脚本，不会调用真实付费模型。

## 6. 验证

### 6.1 向量运行时

```powershell
node .\install\verify-embedding.mjs
```

默认读取插件根目录下的 `runtime/embedding` 与 `models/embedding/bge-m3-onnx-int8`，执行 health / info / 单条 embed / shutdown，期望 `ok: true`、维度 1024、向量 L2 范数约为 1。

### 6.2 DSH 内验收

1. 重启 DSH，确认启动日志没有 `dsh-memory-feiyu ... failed to import` 或 `failed to activate`；
2. 打开 `设置 → 记忆`，确认出现记忆总览；
3. 在 `privateWorkspace` 中新建一个会话，让模型调用 `memory_status`，应返回 JSON；
4. 调用一次 `memory_add` 写入虚构测试事实，再在设置页确认可见；
5. 在 `privateWorkspace` 之外的工作区新建会话，调用记忆工具应被拒绝；
6. 在任意工作区写入 `api_key = sk-xxxx` 的样式，应被秘密检测拒绝。

> 测试与验收请只使用虚构数据，或独立的实验室 profile/工作区。不要用真实私人记忆做安装验收。

## 7. 更新 / 重装

再次运行同一个安装命令即可：

- 依赖按锁文件安装；
- profile 中只处理本插件条目，其他 profile 配置保留；YAML 由解析器按条目结构识别（引号、行内注释、BOM、键顺序均可），保留其他插件配置、注释与用户自定义值；解析失败或出现重复/嵌套条目时停止，不追加新条目；
- **默认保留已有配置、自定义参数与已有工作区/记忆路径**，只补齐模板中缺失的新配置键；
- 模型和 Python 文件已存在且校验通过时跳过；校验不通过时默认报错，确认可覆盖后再加 `install-embedding.ps1 -ForceDownload`；
- 每次安装都会在 `<PROFILE>\.memory-install-backups\` 下创建全新备份（`package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`）；写入后任一步骤失败会尝试恢复原 profile 配置及锁文件；
- 恢复前校验备份完整性与 SHA-256、所属 profile、安装标识，以及目标文件是否被外部修改；校验失败则拒绝恢复并保留备份。备份目录不存在或校验失败时恢复命令返回非零退出码；
- 手动恢复：`node install\configure-profile.mjs --restore --profile-dir <PROFILE> --backup-dir <BACKUP>`（可加 `--install-id <ID>` 进一步限定本次安装的备份）。

### 工作区 / 记忆路径冲突

若现有 `privateWorkspace` / `memoryDir` / `globalMemoryDir` 与传入参数不一致，安装器默认**停止且不写任何文件**，并列出差异。选择其一：

```powershell
# 1) 保留现有路径，继续补齐缺失配置
.\install\install.ps1 -Workspace "C:\new-place" -Profile desktop -KeepExistingPaths

# 2) 展示完整差异后按模板覆盖本插件配置（同时显式给出新的工作区与记忆路径）
.\install\install.ps1 -Workspace "C:\new-place" -Profile desktop `
  -MemoryDir "D:\new-memories" -GlobalMemoryDir "D:\new-memories\global" `
  -ConfirmOverwrite
```

安装器**不会迁移、合并、清空或删除任何已有记忆**；改变工作区但未显式给出新 `-MemoryDir` 时会停止。覆盖确认使用专用参数 `-ConfirmOverwrite`，展示完整差异后一次性确认。

更新前仍建议自行备份 `memoryDir`；本包不执行生产备份或历史迁移。

## 8. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 启动日志 `Cannot find package '@deepseek-ai/schemastery'` | 插件目录未执行 pnpm install | 在插件目录运行 `pnpm install --frozen-lockfile` |
| profile 启动报 YAML 解析错误 | `cordis.patch.yml` 里存在旧 `[]` 或重复的本插件条目 | 用 `install/configure-profile.mjs` 重新写入，或按 `INSTALL_FOR_DSH.md` 检查 |
| 设置页当前工作区禁用 | 会话 cwd 不在 `privateWorkspace` 内 | 在工作区内新建根会话 |
| 向量不可用 | Python/wheel/模型缺失或校验失败 | 重新运行 `install/install-embedding.ps1`，查看 `verify-embedding.mjs` 输出 |
| Curator 不触发 | 未整理回合不足 20 或全是子代理/fork | 使用根会话；或按 `longTermMode` / `curatorThresholdTurns` 调整 |
| 首次启用后历史没有进入记忆 | 只建立新游标，不回填（设计如此） | 需要时显式设置 `curatorBackfill: true` 或运行维护脚本（高风险，不在安装中自动执行） |

## 9. 手动步骤（供审查/排障）

安装器的等价手动流程：

```powershell
# 1. 插件依赖
pnpm install --frozen-lockfile

# 2. 写入 profile（以示例路径为例）
node .\install\configure-profile.mjs `
  --profile-dir "$env:USERPROFILE\.dsh\profiles\desktop" `
  --plugin-dir (Get-Location) `
  --workspace "C:\memory-workspace" `
  --memory-dir "C:\memory-workspace\.dsh\memories-feiyu" `
  --global-memory-dir "C:\memory-workspace\.dsh\memories-feiyu\global"

# 3. profile 依赖
pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" install --no-frozen-lockfile

# 4. 向量运行环境（默认在线；加 -ModelDir / -WheelDir 可离线）
.\install\install-embedding.ps1 -PluginDir (Get-Location)

# 5. 校验
node .\install\verify-embedding.mjs
```

`scripts/` 下的历史重建、迁移、回填、评估、部署脚本均为手动工具，安装器不会调用。它们的使用风险和参数见各自文件头与 `DISASTER_RECOVERY.md`。

### 安装期间的保护范围

遇到 YAML 别名或合并键时，安装器会停止，避免重复注册插件。请在副本中展开后再安装。安装期间请关闭会改写 profile 的程序，不要同时运行多个安装器。系统只接受已登记的配置状态，并检查 pnpm 生成的锁文件中本插件的链接声明。无法确认时保留备份，停止自动恢复。详见 [验证边界](STATUS.md)。
