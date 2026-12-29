# 交给 DSH 自动安装

本文件给能够执行命令的 DSH/AI 代理使用。目标：从仓库地址或本地源码完成**完整、隔离、可验证**的安装，不触碰既有生产记忆，不执行高风险维护脚本，不发起真实付费模型调用。

## 0. 需要向用户确认的输入

- `REPO_SOURCE`：GitHub 仓库地址，或已解压的本地仓库目录；
- `WORKSPACE`：新/目标私人工作区**绝对路径**（例如 `C:\memory-workspace`）；
- `PROFILE`：目标 DSH profile（默认 `desktop`）；
- `DSH_HOME`：默认 `$env:DSH_HOME`，否则 `%USERPROFILE%\.dsh`；
- 可选：`MODEL_DIR`（已有 BGE-M3 ONNX INT8 目录）、`WHEEL_DIR`（离线 Python wheel 目录）。

不要把已有生产工作区当作新安装的测试工作区。若用户要求升级现有安装，先备份 `memoryDir` 与 profile 配置，再按同样流程运行；不要执行历史迁移、历史重建、深度回填。

## 1. 预检

```powershell
$ErrorActionPreference = 'Stop'
node --version
pnpm --version
Get-Command dsh -ErrorAction SilentlyContinue | Select-Object Source
if (-not $env:DSH_HOME) { $env:DSH_HOME = Join-Path $env:USERPROFILE '.dsh' }
Get-ChildItem (Join-Path $env:DSH_HOME 'profiles') -Force | Select-Object Name
```

要求：

- Node >= 22（若当前 DSH 要求更高，以 DSH 为准）；
- pnpm 可用；
- 目标 profile 目录存在。不存在时先按 `INSTALL.md` 第 1 节用 DSH 初始化；
- 记录 `$env:DSH_HOME`、目标 profile 和安装目录，后续保持一致。

## 2. 获取源码

安装到独立目录，不要覆盖已有仓库：

```powershell
$PluginDir = 'C:\dsh-memory-feiyu'
if (Test-Path $PluginDir) { throw "目标目录已存在，停止以免覆盖: $PluginDir" }
git clone <REPO_SOURCE> $PluginDir
Set-Location $PluginDir
```

若 `REPO_SOURCE` 是本地目录，使用 `Copy-Item -Recurse` 复制到新的 `$PluginDir`；复制前确认源目录没有指向生产环境的 Junction/符号链接，复制后检查目标目录的 ReparsePoint。

## 3. 执行完整安装

```powershell
$Workspace = 'C:\memory-workspace'   # 改成用户确认的绝对路径
$Profile   = 'desktop'               # 改成用户确认的 profile
$ModelDir  = ''                      # 可选：已有本地模型目录
$WheelDir  = ''                      # 可选：已下载的 wheel 目录
$installArgs = @(
  '-NoProfile', '-ExecutionPolicy', 'Bypass',
  '-File', (Join-Path $PluginDir 'install\install.ps1'),
  '-Workspace', $Workspace,
  '-Profile', $Profile,
  '-DshHome', $env:DSH_HOME
)
if ($ModelDir) { $installArgs += @('-ModelDir', $ModelDir) }
if ($WheelDir) { $installArgs += @('-WheelDir', $WheelDir) }
powershell @installArgs
if ($LASTEXITCODE -ne 0) { throw "install.ps1 failed ($LASTEXITCODE)" }
```

默认会完整安装 Python、embedding worker、依赖和模型；不要为了省时间默认加 `-SkipEmbedding`。

### 3.1 升级 / 重装现有安装

再次执行同一命令即可，安装器默认：

- 保留 profile 中已有插件的全部配置值和自定义参数，只补齐模板里新增的键；
- 保留现有 `privateWorkspace` / `memoryDir` / `globalMemoryDir`；
- 使用 YAML 解析器识别条目（支持引号 id、行内注释、BOM、name 在 id 前等），保留其他插件配置/注释/自定义值；解析失败、重复或嵌套条目时停止，不追加；
- 写入前在全新目录自动备份 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`，写入后任一步失败会自动恢复（包括 pnpm 修改过的锁文件）；
- 恢复前校验备份完整性/SHA-256、所属 profile 与安装标识；目标文件被外部修改时停止恢复并保留备份；
- 不创建/迁移/合并/清空/删除任何记忆目录。

如果输出提示「检测到已有配置的工作区/记忆路径冲突」（退出码 2），**停止并向用户确认**，不要自动加覆盖参数、不要改用户路径、不要迁移记忆。按用户选择二选一：

- `-KeepExistingPaths`：保留现有路径，继续补齐缺失配置；
- 用户确认按新路径覆盖后，显式传入新的 `-Workspace`、`-MemoryDir`（需要时也传 `-GlobalMemoryDir`）并加 `-ConfirmOverwrite`。安装器会先打印完整差异再写入；若改变工作区却未给新 `-MemoryDir`，会拒绝继续。

若安装失败，确认 profile 已自动恢复（输出含「原 profile 配置已恢复」）；回滚副本位于 `<PROFILE>\.memory-install-backups\`，也可手动执行（备份不存在、校验失败或目标被外部修改时命令返回非零）：

```powershell
node <PluginDir>\install\configure-profile.mjs --restore --profile-dir <PROFILE> --backup-dir <BACKUP_DIR> [--install-id <INSTALL_ID>]
```

## 4. 安装后检查

```powershell
# 4.1 配置文件存在，且路径正确（不要把路径写回成占位值）
$patch = Join-Path $env:DSH_HOME "profiles\$Profile\cordis.patch.yml"
Select-String -Path $patch -Pattern "privateWorkspace:|memoryDir:|embeddingEnabled:|assistedEnabled:|assistedShadow:"

# 4.2 用 YAML 解析器确认只有一个 id 为 dsh-memory-feiyu 的顶层条目（兼容引号/注释/键顺序）
Push-Location $PluginDir
node -e "const fs=require('fs');const {parseDocument,isSeq,isMap}=require('yaml');const d=parseDocument(fs.readFileSync(process.argv[1],'utf8'));if(d.errors.length)process.exit(2);const n=isSeq(d.contents)?d.contents.items.filter(i=>isMap(i)&&i.get('id')==='dsh-memory-feiyu').length:0;console.log(n);process.exit(n===1?0:1)" $patch
Pop-Location

# 4.3 Node 依赖与运行时
Test-Path (Join-Path $PluginDir 'node_modules')
Test-Path (Join-Path $PluginDir 'runtime\embedding\python\python.exe')
Test-Path (Join-Path $PluginDir 'runtime\embedding\worker\embed_worker.py')
Test-Path (Join-Path $PluginDir 'models\embedding\bge-m3-onnx-int8\model_int8.onnx')

# 4.4 模型加载 + 单条向量推理
node (Join-Path $PluginDir 'install\verify-embedding.mjs')
```

期望：

- `cordis.patch.yml` 中只有一个 `dsh-memory-feiyu` 条目；
- `privateWorkspace` = 用户工作区，`memoryDir` = 用户记忆目录；
- `embeddingEnabled: true`；
- `assistedEnabled: false`、`assistedShadow: true`（保持生产配置）；
- `verify-embedding.mjs` 输出 `ok: true`、`dim: 1024`；
- 模型文件 SHA-256 与 `install/model-manifest.json` 一致。

## 5. 启动验证（独立 profile / 端口）

如果可按 `INSTALL.md` 创建独立测试 profile，优先用独立 profile 和独立端口启动：

```powershell
$env:DSH_HOME = <独立 DSH_HOME>
$dsh = <DSH CLI 入口>
& $dsh --profile <独立 profile> --port <独立端口> --no-open
```

查看输出是否有 `failed to import`、`failed to activate`，并确认 launcher 打印了本地 URL。不要在验证阶段调用真实模型；只确认插件加载与设置页可达。

若只能验证现有 profile，启动前记录当前 DSH 版本与 profile 路径，安装后按用户确认的方式重启；不要把生产记忆目录复制到测试 profile 中。

## 6. 禁止自动执行

以下脚本/动作**不要**在安装或自动验证中运行：

- `scripts/rebuild-history.mjs` / `scripts/synthesize-v2.mjs`：会读取历史，`--live` 会调用真实账号模型；
- `scripts/deep-backfill.mjs`、`scripts/migrate-cursors.mjs`：会改动记忆/游标；
- `scripts/deploy-2c41.mjs`：生产部署辅助；
- `scripts/evaluate-*.mjs`、`scripts/eval-retrieval.mjs` 中需要真实模型的模式；
- 任何历史重建、真实记忆迁移、删除或清理操作。

这些工具只在用户明确要求、且目标目录为独立副本时手动运行。

## 7. 给用户的完成回执

完成时报告：

- 插件源码目录、profile、workdir、`DSH_HOME`；
- 安装器退出码；
- profile 配置校验结果（条目数、关键开关）；
- `verify-embedding.mjs` 的 `ok`、维度、模型哈希前缀；
- 启动日志中插件是否加载；
- 任何失败/跳过项（例如 `-SkipEmbedding`），以及未验证项；
- 提醒：需要重启 DSH 后才会加载新 profile。
