param([Parameter(Mandatory=$true)][string]$Helper)
# Client coordinates（客户区坐标验证）：只创建本测试拥有的隐藏窗口，不采集或操作用户窗口。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
if(-not (Test-Path -LiteralPath $Helper -PathType Leaf)){throw '原生组件缺失。'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CoordinateFixtureWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left,Top,Right,Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window,out Rect area);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
}
'@
[void][CoordinateFixtureWin32]::SetThreadDpiAwarenessContext([IntPtr](-4))
. (Join-Path $PSScriptRoot 'native-window-fixture.ps1')
function Get-WindowRectInfo([IntPtr]$Handle){
  $area=New-Object CoordinateFixtureWin32+Rect
  if(-not [CoordinateFixtureWin32]::GetWindowRect($Handle,[ref]$area)){throw '无法核对本轮窗口边界。'}
  return @{x=$area.Left;y=$area.Top;width=($area.Right-$area.Left);height=($area.Bottom-$area.Top)}
}
foreach ($border in @('Sizable', 'None')) {
  $script:testWindow = New-Object System.Windows.Forms.Form
  try {
    $testWindow.ShowInTaskbar = $false
    $testWindow.StartPosition = 'Manual'
    $testWindow.FormBorderStyle = $border
    $testWindow.Location = New-Object System.Drawing.Point -600,-200
    $testWindow.Size = New-Object System.Drawing.Size 500,350
    $windowHandle = $testWindow.Handle
    if ($testWindow.Visible) { throw '夹具不得显示窗口或改变真实前台。' }
    $script:receivedPoint = $null
    $testWindow.Add_MouseDown({param($sender,$event) $script:receivedPoint = @($event.X,$event.Y)})
    $screen = $testWindow.PointToScreen([System.Drawing.Point]::new(73, 91))
    $rect = Get-WindowRectInfo $windowHandle
    [NativeWindowFixture]::Send($windowHandle,$screen.X,$screen.Y,$false)
    [System.Windows.Forms.Application]::DoEvents()
    if ($null -eq $script:receivedPoint -or $receivedPoint[0] -ne 73 -or $receivedPoint[1] -ne 91) {
      throw '测试窗口实际收到的鼠标坐标不正确。'
    }
    $rejected = $false
    try { [NativeWindowFixture]::Send($windowHandle,($rect.x - 1),$rect.y,$false) } catch { $rejected = $true }
    if (-not $rejected) { throw '越界坐标未拒绝。' }
    if ($border -ne 'None') {
      $rejected = $false
      try { [NativeWindowFixture]::Send($windowHandle,($rect.x + 10),($rect.y + 2),$false) } catch { $rejected = $true }
      if (-not $rejected) { throw '非客户区被误当成客户区点击。' }
    }
  } finally { $testWindow.Dispose() }
}
# 隐藏的系统对话框拥有两层真实子窗口，确认消息发给按钮且坐标相对按钮。
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DialogClickFixture {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  private static extern IntPtr CreateWindowEx(int ex, string cls, string title, uint style,
    int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr data);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint first, uint last, uint remove);
  [StructLayout(LayoutKind.Sequential)] private struct MSG {
    public IntPtr hwnd; public uint msg; public UIntPtr wp; public IntPtr lp;
    public uint time; public int x, y; public uint extra;
  }
  public static IntPtr Create(string cls, IntPtr parent, int x, int y, int w, int h) {
    uint style = parent == IntPtr.Zero ? 0x80000000u : 0x50000000u;
    var window = CreateWindowEx(0, cls, "", style, x, y, w, h, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    if (window == IntPtr.Zero) throw new InvalidOperationException("Cannot create fixture window");
    return window;
  }
  public static int MouseDownPoint(IntPtr hwnd) {
    MSG msg;
    return PeekMessage(out msg, hwnd, 0x201, 0x201, 1) ? msg.lp.ToInt32() : -1;
  }
}
'@
$dialog = [DialogClickFixture]::Create('#32770', [IntPtr]::Zero, -600, -200, 260, 220)
try {
  $page = [DialogClickFixture]::Create('Static', $dialog, 20, 30, 200, 140)
  $button = [DialogClickFixture]::Create('Button', $page, 10, 15, 85, 40)
  $rect = Get-WindowRectInfo $dialog
  [NativeWindowFixture]::Send($dialog,($rect.x + 47),($rect.y + 54),$false)
  if ([DialogClickFixture]::MouseDownPoint($button) -ne ((9 -shl 16) -bor 17)) {
    throw '对话框点击未落在嵌套按钮的预期客户区坐标。'
  }
} finally { [void][DialogClickFixture]::DestroyWindow($dialog) }
Write-Output '独立窗口与对话框子控件的坐标转换和实际投递验证通过。'
