param([switch]$Offline, [switch]$SkipInstall, [switch]$ValidateOnly, [switch]$BuildOnly)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'local-context.ps1')
. (Join-Path $PSScriptRoot 'download-sources.ps1')
$RepoRoot = Get-ProjectRoot
$Context = Get-LocalContext
Set-LocalEnvironment $Context $RepoRoot
$Source = Join-Path $RepoRoot '.local/build/dsh/rc3/source'
$Lock = Get-Content -LiteralPath (Join-Path $RepoRoot 'config/dsh/runtime.lock.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$PrepareArgs = @()
if ($Offline) { $PrepareArgs += '--offline' }
if ($SkipInstall -or $ValidateOnly) { $PrepareArgs += '--verify-only' }
& $Context.Python -I -B -X utf8 (Join-Path $PSScriptRoot 'dsh_source.py') @PrepareArgs
if ($LASTEXITCODE) { throw '锁定构建输入核验失败。' }
$Context.Node = Join-Path $Context.Root 'build/dsh/alpha/node/node.exe'
$env:PATH = (Split-Path $Context.Node) + ';' + $env:PATH
if (-not $ValidateOnly) {
  if (-not $SkipInstall) {
    & $Context.Python '-B' '-X' 'utf8' (Join-Path $PSScriptRoot 'prepare-build-cache.py') 'dsh' '--toolchain' ($Lock.package_manager + '/' + (& $Context.Node --version))
    if ($LASTEXITCODE) { throw '代理构建缓存检查失败。' }
    # 官方源码在本仓库下构建，禁止其安装脚本向父仓库写入版本管理钩子。
    $PreviousCI = $env:CI
    $env:CI = 'true'
    Push-Location $Source
    try {
      $Pnpm = $Lock.package_manager -replace '^pnpm@', ''
      $PnpmHome = Join-Path $Context.Root 'tools/pnpm'
      $PnpmEntry = Join-Path $PnpmHome 'node_modules/pnpm/bin/pnpm.mjs'
      $PnpmVersion = if (Test-Path -LiteralPath $PnpmEntry) { & $Context.Node $PnpmEntry --version } else { '' }
      if ($PnpmVersion -ne $Pnpm) {
        if ($Offline) { throw '离线构建缺少当前锁定版本的项目内包管理器。' }
        Invoke-SourceNpm -Arguments @('install','--prefix',$PnpmHome,'--no-save','--package-lock=false',"pnpm@$Pnpm")
      }
      $InstallArgs = @('install', '--frozen-lockfile', '--store-dir', (Join-Path $Context.Root 'cache/pnpm'))
      if ($Offline) { $InstallArgs += '--offline' }
      if ($Offline) { & $Context.Node $PnpmEntry @InstallArgs; if ($LASTEXITCODE) { throw '离线缓存缺少宿主依赖。' } }
      else { Invoke-SourceNpm -Executable $Context.Node -Arguments (@($PnpmEntry) + $InstallArgs) }
      & $Context.Node $PnpmEntry run build
      if ($LASTEXITCODE) { throw '宿主源码构建失败。' }
    } finally { Pop-Location; $env:CI = $PreviousCI }
  }
  & $Context.Node (Join-Path $RepoRoot 'integrations/dsh/voice-terminal/build.mjs')
  if ($LASTEXITCODE) { throw '统一插件构建失败。' }
}
if ($BuildOnly) { return }
# 插件安装只同步现用生产宿主的受管配置，保留现有用户补丁，无第二套持久状态。
& $Context.Python '-B' '-X' 'utf8' (Join-Path $PSScriptRoot 'backend-entry.py') 'voice_terminal.dsh.install' $(if ($ValidateOnly) { '--validate-only' })
if ($LASTEXITCODE) { throw '生产代理宿主配置或版本验证失败。' }
Write-Host '代理宿主使用唯一生产运行目录与数据目录；未制作环境或源码备份。' -ForegroundColor Green
