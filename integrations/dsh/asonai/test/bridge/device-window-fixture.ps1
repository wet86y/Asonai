param([Parameter(Mandatory=$true)][string]$Helper)
# Window fixtures（窗口夹具）：使用内存图像和虚构句柄，不采集真实屏幕、不注入真实输入。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
if(-not (Test-Path -LiteralPath $Helper -PathType Leaf)){throw '原生组件缺失。'}
if(Test-Path -LiteralPath (Join-Path $PSScriptRoot '../../native/win32/device-helper.ps1')){throw '旧桌面脚本执行器仍存在。'}
# 内存图像和无结构回退由正式观察模块的隔离夹具验证。不会启动真实采集。
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../../../..')).Path
Push-Location -LiteralPath $root
try {
  & (Join-Path $root '.local/runtimes/python/python.exe') -B -X utf8 -c 'import sys,os; sys.path[:0]=[os.getcwd(),os.path.join(os.getcwd(),''.local/tools/testing'')]; import asyncio, tests.test_window_observation as t; asyncio.run(t.test_failed_structure_returns_picture_and_valid_visual_observation()); asyncio.run(t.test_visual_action_recheck_skips_failed_accessibility_provider())'
  if ($LASTEXITCODE) { throw '原生窗口图像降级验证失败。' }
} finally { Pop-Location }
. (Join-Path $PSScriptRoot 'native-window-fixture.ps1')
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
try {
  $form.ShowInTaskbar = $false
  $script:clicked = $false
  $script:moved = $false
  $form.Add_MouseDown({param($sender,$e) if ($e.X -eq 10 -and $e.Y -eq 20) { $script:clicked = $true }})
  $form.Add_MouseMove({param($sender,$e) if ($e.X -eq 19 -and $e.Y -eq 28) { $script:moved = $true }})
  $screen = $form.PointToScreen([System.Drawing.Point]::new(10,20))
  [NativeWindowFixture]::Send($form.Handle,$screen.X,$screen.Y,$false)
  [NativeWindowFixture]::Send($form.Handle,($screen.X + 9),($screen.Y + 8),$true)
  [System.Windows.Forms.Application]::DoEvents()
  if (-not $script:clicked -or -not $script:moved) { throw '原生坐标动作未到达隐藏测试窗口。' }
} finally { $form.Dispose() }
Write-Output 'Window image, visual fallback and coordinate fixtures passed.'
