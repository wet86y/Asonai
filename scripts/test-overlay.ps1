# 独立筛选模块的离线测试，构建缓存只使用本工作区，不加载桌面或用户会话。
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$local = Join-Path $root '.local'
$names = 'CARGO_HOME', 'RUSTUP_HOME', 'CARGO_TARGET_DIR', 'TEMP', 'TMP', 'PATH'
$before = @{}
foreach ($name in $names) {
    $before[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
Push-Location -LiteralPath $root
try {
    $env:CARGO_HOME = Join-Path $local 'tools/rust/cargo'
    $env:RUSTUP_HOME = Join-Path $local 'tools/rust/rustup'
    $env:CARGO_TARGET_DIR = Join-Path $local 'build/overlay-standalone'
    $env:TEMP = Join-Path $local 'tmp'
    $env:TMP = $env:TEMP
    $env:PATH = (Join-Path $env:CARGO_HOME 'bin') + [IO.Path]::PathSeparator + $env:PATH
    & (Join-Path $env:CARGO_HOME 'bin/cargo.exe') test --manifest-path modules/screen-observation/overlay/Cargo.toml --locked --offline
    if ($LASTEXITCODE -ne 0) { throw '选区筛选模块回归失败' }
} finally {
    Pop-Location
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name, $before[$name], 'Process')
    }
}
