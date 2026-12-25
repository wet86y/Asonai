param([Parameter(Mandatory=$true)][string]$Directory)
# 独立测试窗口及落点记录。窗口不申请前台，观察和点击由另一个进程完成。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework,System.Windows.Forms,System.Drawing,System.Data
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public sealed class FixtureCover : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
}
public sealed class FixtureCanvas : Form {
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    protected override bool ShowWithoutActivation { get { return true; } }
    public readonly Rectangle Marker = new Rectangle(72, 42, 82, 54);
    protected override void OnPaint(PaintEventArgs e) {
        base.OnPaint(e);
        e.Graphics.FillRectangle(Brushes.Lime, Marker);
    }
}
'@
[void][FixtureCanvas]::SetThreadDpiAwarenessContext([IntPtr](-4))
$events = Join-Path $Directory 'window-events.txt'
$utf8 = [Text.UTF8Encoding]::new($false)
function Record([string]$value) { [IO.File]::AppendAllText($events, $value + [Environment]::NewLine, $utf8) }

[xml]$layout = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
 Width="420" Height="325" Left="25" Top="45" WindowStartupLocation="Manual" ShowInTaskbar="False" ShowActivated="False">
 <StackPanel Margin="12">
  <TextBox x:Name="Note" AutomationProperties.Name="Fixture note" Text="before"/>
  <Button x:Name="Submit" AutomationProperties.Name="Fixture submit" Content="Submit"/>
  <Button x:Name="Open" AutomationProperties.Name="Fixture open" Content="Open"/>
  <CheckBox x:Name="Flag" AutomationProperties.Name="Fixture check" Content="Check"/>
  <DataGrid x:Name="Grid" AutomationProperties.Name="Fixture table" Height="145" AutoGenerateColumns="True" IsReadOnly="True" CanUserAddRows="False"/>
 </StackPanel>
</Window>
'@
$window = [Windows.Markup.XamlReader]::Load([Xml.XmlNodeReader]::new($layout))
$window.Title = 'VoxLock form ' + $PID
$note = $window.FindName('Note')
$note.Add_TextChanged({ Record ('text=' + $note.Text) })
$window.FindName('Submit').Add_Click({ Record 'button=clicked' })
$window.FindName('Open').Add_Click({
  [xml]$dialogLayout = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
 Width="310" Height="160" ShowInTaskbar="False" ShowActivated="False" Title="Fixture dialog">
 <StackPanel>
  <TextBox x:Name="Entry" AutomationProperties.Name="Fixture entry"/>
  <Button AutomationProperties.Name="Duplicate" Content="First"/>
  <Button AutomationProperties.Name="Duplicate" Content="Second"/>
  <Button x:Name="Accept" AutomationProperties.Name="Fixture accept" Content="Accept"/>
 </StackPanel>
</Window>
"@
  $script:dialog = [Windows.Markup.XamlReader]::Load([Xml.XmlNodeReader]::new($dialogLayout))
  $script:dialog.Owner = $window
  $script:dialog.FindName('Entry').Add_TextChanged({ Record ('dialog=' + $script:dialog.FindName('Entry').Text) })
  $script:dialog.FindName('Accept').Add_Click({ Record 'dialog=accepted' })
  $script:dialog.Show()
})
$window.FindName('Flag').Add_Checked({ Record 'flag=checked' })
$table = [Data.DataTable]::new()
[void]$table.Columns.Add('City'); [void]$table.Columns.Add('Value')
[void]$table.Rows.Add('Harbor','Seven'); [void]$table.Rows.Add('Garden','Nine')
$window.FindName('Grid').ItemsSource = $table.DefaultView
$canvas = [FixtureCanvas]::new()
$canvas.Text = 'VoxLock canvas ' + $PID
$canvas.FormBorderStyle = 'None'
$canvas.ShowInTaskbar = $false
$canvas.StartPosition = 'Manual'
$canvas.Location = [Drawing.Point]::new(460,70)
$canvas.ClientSize = [Drawing.Size]::new(260,150)
$canvas.BackColor = [Drawing.Color]::MidnightBlue
$canvas.Add_MouseDown({param($sender,$event)
  Record ("canvas=" + $event.X + "," + $event.Y + "," + $canvas.Marker.Contains($event.Location))
})
$canvas.Add_MouseUp({param($sender,$event) Record ("release=" + $event.X + "," + $event.Y) })
$canvas.Add_KeyDown({param($sender,$event) Record ("key=" + $event.KeyCode) })
$canvas.Add_MouseWheel({param($sender,$event) Record ("wheel=" + $event.Delta) })
$cover = [FixtureCover]::new()
$cover.FormBorderStyle = 'None'
$cover.StartPosition = 'Manual'
$cover.ShowInTaskbar = $false
$cover.TopMost = $true
$cover.BackColor = [Drawing.Color]::Black
$cover.Bounds = $canvas.Bounds
$coverRequest = Join-Path $Directory 'cover-request'
$coverReady = Join-Path $Directory 'cover-ready'
$clock = [Diagnostics.Stopwatch]::StartNew()
$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMilliseconds(150)
$timer.Add_Tick({
  if ([IO.File]::Exists($coverRequest) -and !$cover.Visible) {
    $cover.Show()
    $cover.Refresh()
    [IO.File]::WriteAllText($coverReady, 'visible')
  } elseif (![IO.File]::Exists($coverRequest) -and $cover.Visible) {
    $cover.Hide()
    [IO.File]::Delete($coverReady)
  }
  if ($clock.Elapsed.TotalMinutes -gt 5 -or (Test-Path -LiteralPath (Join-Path $Directory 'stop'))) {
    $timer.Stop()
    if ($script:dialog -and $script:dialog.IsVisible) { $script:dialog.Close() }
    $window.Close()
    [Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()
  }
})
try {
  $window.Show(); $canvas.Show()
  [IO.File]::WriteAllText((Join-Path $Directory 'ready'), [string]$PID, $utf8)
  $timer.Start()
  [Windows.Threading.Dispatcher]::Run()
} finally { $timer.Stop(); $cover.Dispose(); $canvas.Dispose(); if ($window.IsVisible) { $window.Close() } }
