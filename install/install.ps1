#requires -Version 5.1
<#
.SYNOPSIS
  在 Windows 上完整安装 dsh-memory-feiyu（插件 + profile 配置 + 本地向量运行环境）。

.DESCRIPTION
  默认行为：
    - 校验 Node 与 pnpm；
    - 在插件仓库执行 pnpm install --frozen-lockfile；
    - 把插件注册到指定 DSH profile（link 依赖 + bundles + cordis.patch.yml）；
    - 安装 Python 3.12.8 embeddable、embedding worker 与 BGE-M3 ONNX INT8 模型；
    - 运行运行时自检。

  升级/重装安全：
    - 默认保留已有配置、已有工作区/记忆路径，只补齐缺失的新配置键；
    - 工作区/记忆路径冲突时默认停止；-KeepExistingPaths 保留旧路径；
    - -ConfirmOverwrite 展示完整差异后按模板覆盖插件配置（可同时指定新路径）；
    - 写入前自动备份 profile 配置；任何后续安装失败都会恢复原 profile 配置；
    - 不创建、迁移、合并、清空或删除任何记忆目录。

  -SkipNodeDeps / -SkipEmbedding / -SkipProfileDeps 可跳过对应步骤，默认全部执行。
  -ModelDir 指定已有本地模型目录（离线，仍校验 SHA-256）。
  -WheelDir 指定已下载的 Python wheels 目录（离线）。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Workspace,
  [Alias('Profile')][string]$ProfileName = 'desktop',
  [string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }),
  [string]$PluginDir = '',
  [string]$MemoryDir = '',
  [string]$GlobalMemoryDir = '',
  [string]$ModelDir = '',
  [string]$WheelDir = '',
  [switch]$ConfirmOverwrite,
  [switch]$KeepExistingPaths,
  [switch]$SkipEmbedding,
  [switch]$SkipNodeDeps,
  [switch]$SkipProfileDeps
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

function Resolve-AbsPath([string]$PathValue) {
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return $PathValue }
  return [IO.Path]::GetFullPath($PathValue)
}
function New-DirIfMissing([string]$PathValue) {
  if (-not (Test-Path -LiteralPath $PathValue)) { New-Item -ItemType Directory -Path $PathValue -Force | Out-Null }
}
function Invoke-Checked([string]$Exe, [string[]]$Arguments, [string]$WorkingDirectory, [string]$Label) {
  Push-Location -LiteralPath $WorkingDirectory
  try {
    Write-Host "[install] $Label"
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & $Exe @Arguments
      $exitCode = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $previousEap
    }
    if ($exitCode -ne 0) { throw "$Label 失败（exit $exitCode）" }
  } finally {
    Pop-Location
  }
}
function Get-ConfiguredPath([string]$PatchFile, [string]$Key) {
  if (-not (Test-Path -LiteralPath $PatchFile -PathType Leaf)) { return '' }
  $text = Get-Content -LiteralPath $PatchFile -Raw -Encoding UTF8
  $pattern = "(?m)^\s+" + [regex]::Escape($Key) + ":\s*'((?:[^']|'')*)'\s*$"
  if ($text -match $pattern) { return $Matches[1].Replace("''", "'") }
  return ''
}
function Get-BackupMetaForInstall([string]$BackupDir, [string]$InstallToken) {
  $metaFile = Join-Path $BackupDir 'meta.json'
  if (-not (Test-Path -LiteralPath $metaFile -PathType Leaf)) { return $null }
  try {
    $meta = Get-Content -LiteralPath $metaFile -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    return $null
  }
  if ($meta -eq $null) { return $null }
  if ($meta.complete -ne $true) { return $null }
  if ($meta.installId -ne $InstallToken) { return $null }
  return $meta
}
function Restore-ProfileIfBackedUp([string]$ConfigureScript, [string]$ProfileDir, [string]$BackupDir, [string]$InstallToken) {
  $meta = Get-BackupMetaForInstall -BackupDir $BackupDir -InstallToken $InstallToken
  if ($null -eq $meta) {
    Write-Host '[install] 未发现本次安装成功创建的完整备份，不执行自动恢复。'
    return $false
  }
  $metaProfile = [string]$meta.profileDir
  if ([string]::IsNullOrWhiteSpace($metaProfile) -or -not [string]::Equals([IO.Path]::GetFullPath($metaProfile), [IO.Path]::GetFullPath($ProfileDir), [StringComparison]::OrdinalIgnoreCase)) {
    Write-Host '[install] 备份所属 profile 与本次安装不一致，不执行自动恢复。'
    return $false
  }
  Write-Host "[install] 检测到失败后的 profile 回滚副本，正在恢复: $BackupDir"
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & node $ConfigureScript --restore --profile-dir $ProfileDir --backup-dir $BackupDir --install-id $InstallToken
    $restoreExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousEap
  }
  if ($restoreExit -ne 0) {
    throw "profile 自动恢复失败（exit $restoreExit）；请手工检查回滚目录: $BackupDir"
  }
  Write-Host '[install] 原 profile 配置已恢复。'
  return $true
}
function Record-ProfileInstallState([string]$ConfigureScript, [string]$ProfileDir, [string]$BackupDir, [string]$InstallToken) {
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & node $ConfigureScript --record-state --pnpm-finished --profile-dir $ProfileDir --backup-dir $BackupDir --install-id $InstallToken
    $recordExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousEap
  }
  if ($recordExit -ne 0) { throw "记录安装后 profile 状态失败（exit $recordExit）" }
}

if ([string]::IsNullOrWhiteSpace($PluginDir)) { $PluginDir = Split-Path -Parent $PSScriptRoot }
$PluginDir = Resolve-AbsPath $PluginDir
$Workspace = Resolve-AbsPath $Workspace
$DshHome = Resolve-AbsPath $DshHome
if (-not (Test-Path -LiteralPath $PluginDir -PathType Container)) { throw "插件目录不存在: $PluginDir" }
if ([string]::IsNullOrWhiteSpace($Workspace)) { throw 'Workspace 必须是绝对路径' }
if (-not [IO.Path]::IsPathRooted($Workspace)) { throw "Workspace 必须是绝对路径: $Workspace" }
if (-not [string]::IsNullOrWhiteSpace($MemoryDir)) { $MemoryDir = Resolve-AbsPath $MemoryDir }
if (-not [string]::IsNullOrWhiteSpace($GlobalMemoryDir)) { $GlobalMemoryDir = Resolve-AbsPath $GlobalMemoryDir }

$profileDir = Join-Path $DshHome "profiles\$ProfileName"
if (-not (Test-Path -LiteralPath $profileDir -PathType Container)) {
  throw "DSH profile 不存在: $profileDir。请先根据 INSTALL_FOR_DSH.md 初始化 profile，再运行本脚本。"
}

# 0) 工具检查（配置写入前）
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw '未找到 node。请安装 Node.js >= 22（当前 DSH 版本按自身要求可能更高）。' }
$nodeVersion = (& node -p "process.versions.node").Trim()
if ([version]$nodeVersion -lt [version]'22.0.0') { throw "Node.js 版本过低: $nodeVersion（需要 >= 22）" }
$pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
if (-not $pnpm) { throw '未找到 pnpm。请启用 corepack 或安装 pnpm 12.x。' }
$configureScript = Join-Path $PSScriptRoot 'configure-profile.mjs'
if (-not (Test-Path -LiteralPath $configureScript -PathType Leaf)) { throw "缺少 profile 配置脚本: $configureScript" }

New-DirIfMissing $Workspace
$installId = [guid]::NewGuid().ToString('N')
$backupDir = Join-Path $profileDir ('.memory-install-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmssfff') + '-' + $installId.Substring(0, 8))

try {
  # 1) 插件 Node 依赖
  if (-not $SkipNodeDeps) {
    Invoke-Checked -Exe 'pnpm' -Arguments @('install', '--frozen-lockfile') -WorkingDirectory $PluginDir -Label '安装插件 Node 依赖'
  }

  # 2) 注册 profile；合并/冲突判定/备份都由 configure-profile.mjs 完成
  $configureArgs = @('--profile-dir', $profileDir, '--plugin-dir', $PluginDir, '--workspace', $Workspace, '--backup-dir', $backupDir, '--install-id', $installId)
  if (-not [string]::IsNullOrWhiteSpace($MemoryDir)) { $configureArgs += @('--memory-dir', $MemoryDir) }
  if (-not [string]::IsNullOrWhiteSpace($GlobalMemoryDir)) { $configureArgs += @('--global-memory-dir', $GlobalMemoryDir) }
  if ($ConfirmOverwrite) { $configureArgs += '--confirm-overwrite' }
  if ($KeepExistingPaths) { $configureArgs += '--keep-existing-paths' }
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & node $configureScript @configureArgs
    $configureExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousEap
  }
  if ($configureExit -ne 0) { throw "写入 profile 配置失败（exit $configureExit）" }

  # 3) profile 依赖安装（把 link: 插件解析到 node_modules）
  if (-not $SkipProfileDeps) {
    $pnpmFailure = $null
    try {
      Invoke-Checked -Exe 'pnpm' -Arguments @('install', '--no-frozen-lockfile') -WorkingDirectory $profileDir -Label '安装 profile 依赖（含 dsh-memory-feiyu link）'
    } catch {
      $pnpmFailure = $_
    }
    # 只允许登记匹配插件依赖的 pnpm 锁文件。配置文件必须保持已知状态。
    try {
      Record-ProfileInstallState -ConfigureScript $configureScript -ProfileDir $profileDir -BackupDir $backupDir -InstallToken $installId
    } catch {
      if ($null -eq $pnpmFailure) { throw }
      Write-Warning "记录安装后 profile 状态失败：$($_.Exception.Message)"
    }
    if ($null -ne $pnpmFailure) { throw $pnpmFailure }
  }

  # 4) 本地向量运行环境
  if (-not $SkipEmbedding) {
    $embeddingScript = Join-Path $PSScriptRoot 'install-embedding.ps1'
    $embeddingArgs = @{ PluginDir = $PluginDir }
    if (-not [string]::IsNullOrWhiteSpace($ModelDir)) { $embeddingArgs.ModelDir = Resolve-AbsPath $ModelDir }
    if (-not [string]::IsNullOrWhiteSpace($WheelDir)) { $embeddingArgs.WheelDir = Resolve-AbsPath $WheelDir }
    & $embeddingScript @embeddingArgs
    if ($LASTEXITCODE -ne 0) { throw 'embedding 运行环境安装失败' }
  }
} catch {
  $failure = $_
  try {
    $restored = Restore-ProfileIfBackedUp -ConfigureScript $configureScript -ProfileDir $profileDir -BackupDir $backupDir -InstallToken $installId
    if (-not $restored) {
      Write-Warning "本次安装失败，未执行自动恢复；如存在有效备份，可在确认后手动恢复: $backupDir"
    }
  } catch {
    Write-Warning "回滚 profile 配置也失败：$($_.Exception.Message)"
  }
  throw $failure
}

$patchFile = Join-Path $profileDir 'cordis.patch.yml'
$resolvedMemory = Get-ConfiguredPath -PatchFile $patchFile -Key 'memoryDir'
$resolvedGlobal = Get-ConfiguredPath -PatchFile $patchFile -Key 'globalMemoryDir'
Write-Host ''
Write-Host '[install] 安装完成。'
Write-Host "[install] workspace: $Workspace"
if ($resolvedMemory) { Write-Host "[install] memoryDir: $resolvedMemory" }
if ($resolvedGlobal) { Write-Host "[install] globalMemoryDir: $resolvedGlobal" }
Write-Host "[install] profile:   $profileDir"
if (Test-Path -LiteralPath (Join-Path $backupDir 'meta.json') -PathType Leaf) {
  Write-Host "[install] 配置回滚副本: $backupDir"
}
Write-Host '[install] 请重启 DSH 后打开 设置 → 记忆。首次启用 Curator 只建立基线，不自动回填历史。'
