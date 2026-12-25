param([Parameter(Mandatory=$true)][string]$Helper)
# 读取边界直接验证生产原生纯函数，不访问用户剪贴板或桌面。
$ErrorActionPreference='Stop'
$assembly=[Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $Helper).Path)
$bridge=$assembly.GetType('DeepSeek.Cua.Windows.DeviceBridge',$true)
foreach($name in @('CheckMaterials','CheckAuxiliary')){
  $method=$bridge.GetMethod($name,[Reflection.BindingFlags]'NonPublic,Static')
  if(-not $method.Invoke($null,@())){throw ('原生有界读取失败：'+$name)}
}
Write-Output '原生正文、表格、剪贴板写入上限和元数据分页已验证。'
