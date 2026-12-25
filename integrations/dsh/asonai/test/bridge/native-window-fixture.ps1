# 仅供隔离夹具从本仓构建目录调用实际原生方法。不能访问其他进程持有的窗口。
$binary = (Resolve-Path (Join-Path $PSScriptRoot '../../../../../.local/build/tools/dsh-cua/win-x64/dsh-cua-windows.exe')).Path
Add-Type -TypeDefinition @'
using System;
using System.Reflection;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class NativeWindowFixture {
  static Assembly dll;
  const BindingFlags Flags = BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public;
  static Type T(string name) { return dll.GetType("DeepSeek.Cua.Windows." + name, true); }
  static object Make(string name, params object[] args) {
    return Activator.CreateInstance(T(name), BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic,
      null, args, null);
  }
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr handle, out Rect area);
  [StructLayout(LayoutKind.Sequential)] struct Rect {public int Left, Top, Right, Bottom;}
  public static void Load(string path) { dll = Assembly.LoadFrom(path); }
  public static void Send(IntPtr handle, int screenX, int screenY, bool move) {
    uint pid;
    Rect rect;
    if (GetWindowThreadProcessId(handle, out pid) == 0 || pid != Process.GetCurrentProcess().Id
      || IsWindowVisible(handle) || !GetWindowRect(handle, out rect)) throw new Exception("Invalid fixture window");
    var config = T("PrivateEntry").GetField("Config", Flags).GetValue(null);
    var ctx = Make("RequestContext", config, CancellationToken.None, null, null, null, null, null, Guid.Empty);
    var window = Make("WindowState", Make("ResolvedWindow",handle,"Fixture",null,"Fixture",pid,null));
    var area = Make("Win32+Rect");
    foreach (var field in typeof(Rect).GetFields())
      area.GetType().GetField(field.Name, BindingFlags.Instance | BindingFlags.NonPublic).SetValue(area, field.GetValue(rect));
    var geometry = Make("WindowGeometry",area,(uint)96);
    double x = screenX - rect.Left, y = screenY - rect.Top;
    var method = T("Input").GetMethod(move ? "ResolveMoveWindowMouse" : "ResolveClickWindowMouse",Flags);
    var args = move ? new object[]{window,geometry,x,y,ctx} :
      new object[]{window,geometry,x,y,"left",1,new string[0],null,ctx,new Action(delegate{})};
    ((Delegate)method.Invoke(null,args)).DynamicInvoke();
  }
}
'@
[NativeWindowFixture]::Load($binary)
