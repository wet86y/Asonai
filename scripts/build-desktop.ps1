param(
  [switch]$Debug,[switch]$SkipFrontend,
  [ValidateSet('product','installer')][string]$BuildTarget='product', # BuildTarget（入口职责构建目标）。
  [ValidateSet('debug','release')][string]$OptimizationLevel='release',
  [switch]$ClientValidation, # ClientValidation（按需构建轻客户端专项验收安装器）。
  [switch]$Qualification,[switch]$DesktopOnly,[switch]$BootstrapOnly,[switch]$DemoLauncherOnly,[switch]$RequireExisting,
  [string]$ProgramPackage='' # ProgramPackage（安装器嵌入的统一正式程序包）。
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'desktop-pipeline.ps1')
. (Join-Path $PSScriptRoot 'download-sources.ps1')
$DesktopRepo=Get-ProjectRoot
if ($args.Count) { throw '构建脚本不接受产品运行参数。' }
if ($Debug) { $OptimizationLevel='debug' }
if ($DesktopOnly -and $BootstrapOnly) { throw '不能同时指定仅构建宿主和仅构建根入口。' }
if ($DemoLauncherOnly -and ($DesktopOnly -or $BootstrapOnly -or $BuildTarget -ne 'product')) {throw '演示启动器不能与其它入口选择同时指定。'}
if ($ClientValidation -and ($BuildTarget -ne 'installer' -or $Qualification)) {throw '轻客户端专项验收仅用于独立安装器构建。'}
if ($Qualification -and $BuildTarget -ne 'installer') { throw '自动验收仅用于安装器；正式程序始终使用同一构建。' }
if ($BuildTarget -eq 'installer' -and -not (Test-Path -LiteralPath $ProgramPackage -PathType Leaf)) { throw '安装器必须嵌入已组装的正式程序包。' }
$SavedTarget=$env:CARGO_TARGET_DIR;$SavedCargo=$env:CARGO_HOME;$SavedRustup=$env:RUSTUP_HOME;$SavedFlags=$env:RUSTFLAGS;$SavedEncoded=$env:CARGO_ENCODED_RUSTFLAGS;$SavedPackage=$env:ASONAI_PROGRAM_PACKAGE;$SavedEmbedded=$env:ASONAI_EMBEDDED_APP
Enter-DesktopPipeline
try {
  $CargoCommand=Join-Path $DesktopRepo '.local/tools/rust/cargo/bin/cargo.exe'
  $env:CARGO_HOME=Join-Path $DesktopRepo '.local/tools/rust/cargo';$env:RUSTUP_HOME=Join-Path $DesktopRepo '.local/tools/rust/rustup'
  $InstallerName='AsonaiSetup.exe'
  if ($ClientValidation) {
    $InstallerName='AsonaiClientValidationSetup.exe'
    Write-Host '仅供轻客户端专项验收，不更新本机或正式分发目录。'
  }
  $CacheTarget=if ($ClientValidation) {'client-validation'} elseif ($Qualification) {'installer-qualification'} else {$BuildTarget}
  $OutputRoot=Join-Path $DesktopRepo ".local/build/desktop/$CacheTarget"
  if ($BuildTarget -eq 'product' -and ($OptimizationLevel -eq 'debug' -or $DesktopOnly -or $BootstrapOnly -or $DemoLauncherOnly)) {$OutputRoot=Join-Path $DesktopRepo ".local/build/desktop/product/stamps/$OptimizationLevel"}
  $env:CARGO_TARGET_DIR=Join-Path $DesktopRepo ".local/build/desktop/product" # 两个职责复用原生依赖编译缓存。
  Initialize-DesktopWindowsSdk
  $env:RUSTFLAGS=Get-DesktopRustFlags $SavedFlags;$env:CARGO_ENCODED_RUSTFLAGS=$null
  $env:ASONAI_PROGRAM_PACKAGE=if ($ProgramPackage) {[IO.Path]::GetFullPath($ProgramPackage)} else {$null}
  $env:ASONAI_EMBEDDED_APP=$null # 正式程序不嵌入自身；旧分发路径不再参与构建。
  Push-Location $DesktopRepo
  try {
    & (Join-Path $PSScriptRoot 'prepare-update-kit.ps1');if ($LASTEXITCODE) {throw '下载组件准备失败。'}
    if ($BuildTarget -eq 'product' -and -not $SkipFrontend -and -not $BootstrapOnly -and -not $DemoLauncherOnly) {
      if (-not (Invoke-DesktopBuildState -Operation check -Stage frontend)) {
        Invoke-DesktopStage '前端类型检查与正式构建' {
          Invoke-DesktopBuildState -Operation begin -Stage frontend
          & npm run frontend:build;if ($LASTEXITCODE) {throw '界面构建失败。'}
          Invoke-DesktopBuildState -Operation record -Stage frontend
        }
      }
    }
    [string[]]$ProfileArgs=@();if ($OptimizationLevel -eq 'release') {$ProfileArgs=@('--release')}
    $Built=@()
    $CargoArgs=@('build','--manifest-path','apps/desktop/Cargo.toml','--locked')
    if ($BuildTarget -eq 'installer') {
      $Features='asonai-installer/custom-protocol';if ($Qualification) {$Features+=',asonai-installer/qualification'}
      $CargoArgs+=@('-p','asonai-installer','--bin','AsonaiSetup','--features',$Features);$Built=@('installer')
      if ($ClientValidation) { $Built=@('client-validation') }
    } else {
      $Features=@()
      if (-not $BootstrapOnly -and -not $DemoLauncherOnly) {
        $CargoArgs+=@('-p','asonai-desktop','--bin','AsonaiDesktop');$Features+='asonai-desktop/custom-protocol';$Features+='asonai-desktop/native-audio';$Features+='asonai-desktop/ssh-device';$Built+='desktop'
      }
      if (-not $DesktopOnly) {
        $Bin=if ($DemoLauncherOnly) {'AsonaiUIDemo'} else {'Asonai'}
        $CargoArgs+=@('-p','asonai-bootstrap','--bin',$Bin);$Features+='asonai-bootstrap/custom-protocol';$Built+= $(if ($DemoLauncherOnly) {'demo'} else {'bootstrap'})
      }
      $CargoArgs+=@('--features',($Features -join ','))
    }
    $Components=$Built -join ','
    if ($BuildTarget -eq 'product' -and $Built -contains 'desktop' -and -not $RequireExisting) {
      Invoke-DesktopStage '准备固定 DSH（代理执行宿主）电脑控制组件' {
        & (Join-Path $DesktopRepo '.local/runtimes/python/python.exe') -I -B (Join-Path $PSScriptRoot 'dsh_cua.py')
        if ($LASTEXITCODE) {throw '原生电脑控制组件构建或完整性核验失败。'}
        & (Join-Path $DesktopRepo '.local/runtimes/python/python.exe') -I -B (Join-Path $PSScriptRoot 'dsh_animator.py')
        if ($LASTEXITCODE) {throw '官方光标绘制组件本地装配失败。'}
        & (Join-Path $DesktopRepo '.local/runtimes/python/python.exe') -I -B (Join-Path $PSScriptRoot 'dsh_app_cast.py')
        if ($LASTEXITCODE) {throw '官方应用投屏组件构建或完整性核验失败。'}
      }
      Invoke-DesktopStage '准备固定原生 AEC（回声消除）依赖' {
        & (Join-Path $PSScriptRoot 'prepare-native-audio.ps1')
        & (Join-Path $PSScriptRoot 'prepare-libopus.ps1')
        if ($LASTEXITCODE) {throw '原生 AEC 固定依赖准备失败。'}
      }
    }
    if (-not (Invoke-DesktopBuildState -Operation check -Stage $BuildTarget -Optimization $OptimizationLevel -Components $Components -Qualification:$Qualification)) {
      if ($RequireExisting) {throw '要求复用的原生产物缺失、输入变化或摘要不符；未重新编译。'}
      Invoke-DesktopStage ('原生优化构建：'+$Components) {
        Invoke-DesktopBuildState -Operation begin -Stage $BuildTarget -Optimization $OptimizationLevel -Components $Components -Qualification:$Qualification
        # 两个产品入口使用同一调用，统一依赖特性；默认不构建演示启动器。
        Invoke-SourceCargo -Executable $CargoCommand -Arguments ($CargoArgs+$ProfileArgs)
        if ($LASTEXITCODE) {throw '原生构建失败。'}
        if ($BuildTarget -eq 'installer') {
          $InstallerOutput=Join-Path $OutputRoot $OptimizationLevel;New-Item -ItemType Directory -Path $InstallerOutput -Force | Out-Null
          Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR "$OptimizationLevel/AsonaiSetup.exe") -Destination (Join-Path $InstallerOutput $InstallerName) -Force
        }
        Invoke-DesktopBuildState -Operation record -Stage $BuildTarget -Optimization $OptimizationLevel -Components $Components -Qualification:$Qualification
      }
    }
    if ($BuildTarget -eq 'product') {
      if ($OptimizationLevel -eq 'debug' -and $Built -contains 'desktop') {
        $DemoCache=Join-Path $DesktopRepo '.local/build/desktop/debug';New-Item -ItemType Directory -Path $DemoCache -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'debug/AsonaiDesktop.exe') -Destination (Join-Path $DemoCache 'AsonaiDesktop.exe') -Force
      }
    }
    $Stamp=[ordered]@{schema=2;version=(Get-Content package.json -Raw -Encoding UTF8 | ConvertFrom-Json).version;role=$BuildTarget;optimization_level=$OptimizationLevel;qualification=[bool]$Qualification;built_components=$Built;program_package_sha256=$(if ($ProgramPackage) {Get-Sha256File -LiteralPath $ProgramPackage} else {$null});fields=[ordered]@{schema='统一构建戳格式';version='产品版本';role='product（正式程序）或 installer（安装器）';optimization_level='debug（调试）或 release（优化）';qualification='是否开放隔离自动验收';built_components='已构建入口职责';program_package_sha256='安装器内嵌统一包的 SHA-256（摘要）'}}
    if ($ClientValidation) { $Stamp.role='client-validation';$Stamp.fields.role='client-validation（仅供轻客户端专项验收）' }
    New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $OutputRoot 'build-stamp.json'),($Stamp | ConvertTo-Json -Depth 6),[Text.UTF8Encoding]::new($false))
    Write-Host "构建完成：$DesktopRepo/.local/build/desktop/$CacheTarget/$OptimizationLevel" -ForegroundColor Green
  } finally {Pop-Location}
} finally {$env:CARGO_TARGET_DIR=$SavedTarget;$env:CARGO_HOME=$SavedCargo;$env:RUSTUP_HOME=$SavedRustup;$env:RUSTFLAGS=$SavedFlags;$env:CARGO_ENCODED_RUSTFLAGS=$SavedEncoded;$env:ASONAI_PROGRAM_PACKAGE=$SavedPackage;$env:ASONAI_EMBEDDED_APP=$SavedEmbedded;Exit-DesktopPipeline}
