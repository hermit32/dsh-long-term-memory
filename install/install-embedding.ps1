#requires -Version 5.1
<#
.SYNOPSIS
  安装 dsh-memory-feiyu 的本地向量运行环境（Windows x64）。

.DESCRIPTION
  默认完整安装：
    1. Python 3.12.8 embeddable（下载 + SHA-256 校验）；
    2. pip 与固定版本、带 SHA-256 的 Python 依赖；
    3. embedding worker 源码；
    4. BGE-M3 ONNX INT8 模型（下载 + 每个文件 SHA-256 校验）。
  -ModelDir 可指定已有本地模型目录，走离线安装（仍做 SHA-256 校验）。
  所有下载失败/哈希不符都会立即停止，不会静默继续。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$PluginDir,
  [string]$ModelDir = '',
  [string]$WheelDir = '',
  [switch]$SkipModel,
  [switch]$SkipPythonPackages,
  [switch]$ForceDownload,
  [switch]$SkipVerify
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

function Resolve-AbsPath([string]$PathValue) {
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return $PathValue }
  return [IO.Path]::GetFullPath($PathValue)
}
function New-DirIfMissing([string]$PathValue) {
  if (-not (Test-Path -LiteralPath $PathValue)) {
    New-Item -ItemType Directory -Path $PathValue -Force | Out-Null
  }
}
function Get-Sha256([string]$PathValue) {
  return (Get-FileHash -LiteralPath $PathValue -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Test-File([string]$PathValue, [string]$Sha256, [long]$Bytes) {
  if (-not (Test-Path -LiteralPath $PathValue -PathType Leaf)) { return $false }
  if ($Bytes -gt 0) {
    $length = (Get-Item -LiteralPath $PathValue).Length
    if ($length -ne $Bytes) { return $false }
  }
  if (-not [string]::IsNullOrWhiteSpace($Sha256)) {
    return (Get-Sha256 $PathValue) -eq $Sha256.ToLowerInvariant()
  }
  return $true
}
function Get-VerifiedDownload([string]$Url, [string]$Destination, [string]$Sha256, [long]$Bytes, [switch]$Force) {
  if (Test-File $Destination $Sha256 $Bytes) {
    Write-Host "[embedding] 已存在且校验通过: $Destination"
    return
  }
  if ((Test-Path -LiteralPath $Destination) -and -not $Force) {
    throw "目标文件已存在但校验不通过，拒绝覆盖：$Destination（确认后加 -ForceDownload 重试）"
  }
  New-DirIfMissing (Split-Path -Parent $Destination)
  $part = "$Destination.part"
  Write-Host "[embedding] 下载: $Url"
  Invoke-WebRequest -Uri $Url -OutFile $part -UseBasicParsing -TimeoutSec 600
  if (-not (Test-File $part $Sha256 $Bytes)) {
    throw "下载文件校验失败: $Url -> $part"
  }
  Move-Item -LiteralPath $part -Destination $Destination -Force
  Write-Host "[embedding] 校验通过: $Destination"
}
function Expand-Wheel([string]$Wheel, [string]$Destination) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  New-DirIfMissing $Destination
  $zip = [IO.Compression.ZipFile]::OpenRead($Wheel)
  try {
    foreach ($entry in $zip.Entries) {
      if ([string]::IsNullOrEmpty($entry.Name)) { continue }
      $target = Join-Path $Destination ($entry.FullName -replace '/', '\')
      New-DirIfMissing (Split-Path -Parent $target)
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
    }
  } finally {
    $zip.Dispose()
  }
}
function Copy-VerifiedFile([string]$Source, [string]$Destination, [string]$Sha256, [long]$Bytes) {
  if (-not (Test-File $Source $Sha256 $Bytes)) {
    throw "离线文件缺失或校验失败: $Source"
  }
  if (Test-File $Destination $Sha256 $Bytes) {
    Write-Host "[embedding] 已存在且校验通过: $Destination"
    return
  }
  New-DirIfMissing (Split-Path -Parent $Destination)
  Copy-Item -LiteralPath $Source -Destination $Destination -Force
  if (-not (Test-File $Destination $Sha256 $Bytes)) {
    throw "复制后校验失败: $Destination"
  }
  Write-Host "[embedding] 离线复制并校验通过: $Destination"
}

$PluginDir = Resolve-AbsPath $PluginDir
if (-not (Test-Path -LiteralPath $PluginDir -PathType Container)) {
  throw "插件目录不存在: $PluginDir"
}
$runtimeManifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'runtime-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$modelManifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'model-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$wheelManifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'wheel-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$requirements = Join-Path $PSScriptRoot $runtimeManifest.requirements
if (-not (Test-Path -LiteralPath $requirements -PathType Leaf)) { throw "依赖锁文件缺失: $requirements" }

$cacheDir = Join-Path $env:TEMP 'dsh-memory-feiyu-install-cache'
New-DirIfMissing $cacheDir
$runtimeDir = Join-Path $PluginDir 'runtime\embedding'
$pythonDir = Join-Path $runtimeDir 'python'
$sitePackages = Join-Path $runtimeDir 'venv\Lib\site-packages'
$workerDir = Join-Path $runtimeDir 'worker'
$modelInstallDir = Join-Path $PluginDir ($modelManifest.installDir -replace '/', '\')
New-DirIfMissing $runtimeDir
New-DirIfMissing $workerDir
New-DirIfMissing $sitePackages

# 1) Python 3.12.8 embeddable
$pythonExe = Join-Path $pythonDir 'python.exe'
if (-not (Test-Path -LiteralPath $pythonExe -PathType Leaf)) {
  $pythonZip = Join-Path $cacheDir 'python-3.12.8-embed-amd64.zip'
  Get-VerifiedDownload -Url $runtimeManifest.python.url -Destination $pythonZip -Sha256 $runtimeManifest.python.sha256 -Bytes ([long]$runtimeManifest.python.bytes) -Force:$ForceDownload
  New-DirIfMissing $pythonDir
  Expand-Archive -LiteralPath $pythonZip -DestinationPath $pythonDir -Force
} else {
  Write-Host "[embedding] 使用已有 Python: $pythonExe"
}
if (-not (Test-Path -LiteralPath $pythonExe -PathType Leaf)) { throw "Python 解压后缺少 $pythonExe" }

# 让 embeddable Python 使用仓库内的 site-packages；不写注册表、不改全局 Python。
$pth = Join-Path $pythonDir 'python312._pth'
$pthLines = @('python312.zip', '.', '..\venv\Lib\site-packages', 'import site')
[IO.File]::WriteAllLines($pth, $pthLines, (New-Object System.Text.UTF8Encoding($false)))
$pyVersion = (& $pythonExe -c "import sys; print('.'.join(map(str, sys.version_info[:3])))").Trim()
if ($pyVersion -ne '3.12.8') { throw "Python 版本不符：$pyVersion != 3.12.8" }

# 2) pip 与 Python 依赖
if (-not $SkipPythonPackages) {
  $wheelCache = if ([string]::IsNullOrWhiteSpace($WheelDir)) { Join-Path $cacheDir 'wheels' } else { Resolve-AbsPath $WheelDir }
  if ([string]::IsNullOrWhiteSpace($WheelDir)) {
    New-DirIfMissing $wheelCache
    foreach ($wheel in $wheelManifest) {
      $wheelPath = Join-Path $wheelCache $wheel.filename
      Get-VerifiedDownload -Url $wheel.url -Destination $wheelPath -Sha256 $wheel.sha256 -Bytes ([long]$wheel.bytes) -Force:$ForceDownload
    }
  } else {
    foreach ($wheel in $wheelManifest) {
      $wheelPath = Join-Path $wheelCache $wheel.filename
      if (-not (Test-File $wheelPath $wheel.sha256 ([long]$wheel.bytes))) {
        throw "离线 wheel 缺失或校验失败: $wheelPath"
      }
    }
  }
  $pipEntry = $wheelManifest | Where-Object { $_.name -eq 'pip' } | Select-Object -First 1
  if (-not $pipEntry) { throw 'wheel-manifest.json 缺少 pip' }
  $pipWheel = Join-Path $wheelCache $pipEntry.filename
  Expand-Wheel -Wheel $pipWheel -Destination $sitePackages
  $pipVersion = (& $pythonExe -m pip --version 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $pipVersion -notmatch 'pip 26\.3\.1') { throw "pip 安装失败: $pipVersion" }
  Write-Host "[embedding] 安装 Python 依赖（本地 wheel + 锁定版本 + 哈希校验）..."
  $previousEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $pythonExe -m pip install --no-input --no-index --find-links $wheelCache --disable-pip-version-check --no-warn-script-location --only-binary=:all: --require-hashes --upgrade --target $sitePackages -r $requirements
    $pipExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousEap
  }
  if ($pipExit -ne 0) { throw "Python 依赖安装失败（exit $pipExit）" }
}

# 3) embedding worker
$workerSource = Join-Path $PSScriptRoot 'embedding\embed_worker.py'
$workerTarget = Join-Path $workerDir 'embed_worker.py'
if (-not (Test-Path -LiteralPath $workerSource -PathType Leaf)) { throw "worker 源码缺失: $workerSource" }
Copy-Item -LiteralPath $workerSource -Destination $workerTarget -Force
Write-Host "[embedding] worker 已复制: $workerTarget"

# 4) 模型文件
if (-not $SkipModel) {
  if ([string]::IsNullOrWhiteSpace($ModelDir)) {
    foreach ($file in $modelManifest.files) {
      $destination = Join-Path $modelInstallDir $file.path
      if (Test-File $destination $file.sha256 ([long]$file.bytes)) {
        Write-Host "[embedding] 模型文件已存在且校验通过: $($file.path)"
      } else {
        if ((Test-Path -LiteralPath $destination) -and -not $ForceDownload) {
          throw "模型文件已存在但校验失败，拒绝覆盖：$destination（确认后加 -ForceDownload 重试）"
        }
        Get-VerifiedDownload -Url $file.url -Destination $destination -Sha256 $file.sha256 -Bytes ([long]$file.bytes) -Force:$ForceDownload
      }
    }
  } else {
    $ModelDir = Resolve-AbsPath $ModelDir
    foreach ($file in $modelManifest.files) {
      $source = Join-Path $ModelDir ($file.path -replace '/', '\')
      $destination = Join-Path $modelInstallDir ($file.path -replace '/', '\')
      Copy-VerifiedFile -Source $source -Destination $destination -Sha256 $file.sha256 -Bytes ([long]$file.bytes)
    }
  }
}

# 5) 运行时自检（模型加载 + 单条推理）
if (-not $SkipVerify) {
  $verifyScript = Join-Path $PSScriptRoot 'verify-embedding.mjs'
  $verifyArgs = @($verifyScript, '--python', $pythonExe, '--worker', $workerTarget, '--model-dir', $modelInstallDir)
  $verifyOutput = & node @verifyArgs 2>&1
  if ($LASTEXITCODE -ne 0) {
    $verifyOutput | ForEach-Object { Write-Host $_ }
    throw "embedding 自检失败（exit $LASTEXITCODE）"
  }
  Write-Host "[embedding] 自检通过"
  $verifyOutput | ForEach-Object { Write-Host $_ }
}

Write-Host "[embedding] 完成。runtime=$runtimeDir model=$modelInstallDir"
