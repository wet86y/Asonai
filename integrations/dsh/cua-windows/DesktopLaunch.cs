// 已明确授权的应用通过当前会话的交互式桌面外壳启动，绝不继承辅助进程的回收作业。
// COM（组件对象模型）仅获取桌面自动化对象，不接收命令行、动态动词或任意路径。
using System.Runtime.InteropServices;
using DeepSeek.Cua.Protocol;
using Microsoft.Win32.SafeHandles;

namespace DeepSeek.Cua.Windows;

internal static class DesktopLaunch
{
    [ComImport, Guid("85CB6900-4D95-11CF-960C-0080C7F4EE85"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellWindows
    {
        // IDispatch（自动化调度接口）四项，随后为 IShellWindows（外壳窗口集合）方法。
        void TypeCount(); void TypeInfo(); void Names(); void Invoke();
        void Count(); void Item(); void Enumerator(); void Register(); void Pending();
        void Revoke(); void Navigate(); void Activated();
        [return: MarshalAs(UnmanagedType.IDispatch)]
        object FindWindowSW([In, MarshalAs(UnmanagedType.Struct)] ref object location,
            [In, MarshalAs(UnmanagedType.Struct)] ref object root, int windowClass, out int hwnd, int options);
    }

    [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IServiceProvider
    {
        [return: MarshalAs(UnmanagedType.Interface)]
        IShellBrowser QueryService(ref Guid service, ref Guid kind);
    }

    [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellBrowser
    {
        void GetWindow(out nint window); void ContextHelp(); void InsertMenus(); void SetMenu(); void RemoveMenus();
        void SetStatus(); void Enable(); void Translate(); void BrowseObject(); void Stream(); void ControlWindow(); void SendControl();
        [return: MarshalAs(UnmanagedType.Interface)]
        IShellView QueryActiveShellView();
    }

    [ComImport, Guid("000214E3-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellView
    {
        void GetWindow(); void ContextHelp(); void Translate(); void Modeless(); void Activate(); void Refresh();
        void Create(); void Destroy(); void Info(); void AddPages(); void SaveState(); void Select();
        [return: MarshalAs(UnmanagedType.IDispatch)]
        object GetItemObject(uint item, ref Guid kind);
    }

    [DllImport("user32.dll")] private static extern nint GetShellWindow();

    internal static SafeProcessHandle? Launch(string target, Action? before)
    {
        var objects = new Stack<object>();
        T Own<T>(T item) where T : class
        {
            if (item == null) throw new NativeFailure("SHELL_UNAVAILABLE", "No desktop broker");
            objects.Push(item);
            return item;
        }
        try
        {
            var type = Type.GetTypeFromCLSID(new Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39"), true)!;
            var windows = (IShellWindows)Own(Activator.CreateInstance(type)!);
            object location = 0, root = null!;
            var desktop = (IServiceProvider)Own(windows.FindWindowSW(ref location, ref root, 8, out _, 1));
            var sid = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
            var browserId = typeof(IShellBrowser).GUID;
            var browser = Own(desktop.QueryService(ref sid, ref browserId));
            browser.GetWindow(out var host);
            if (Win32.GetWindowThreadProcessId(host, out var pid) == 0 ||
                Win32.GetWindowThreadProcessId(GetShellWindow(), out var expected) == 0 || pid != expected ||
                !string.Equals(Applications.RunningExecutable(checked((int)pid)),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"),
                    StringComparison.OrdinalIgnoreCase))
                throw new NativeFailure("SHELL_UNAVAILABLE", "Desktop owner changed");
            var view = Own(browser.QueryActiveShellView());
            var dispatch = new Guid("00020400-0000-0000-C000-000000000046");
            dynamic background = Own(view.GetItemObject(0, ref dispatch));
            dynamic shell = Own((object)background.Application);
            var directory = Path.IsPathFullyQualified(target) ? Path.GetDirectoryName(target) : "";
            DesktopSession.RequireInteractive();
            before?.Invoke();
            shell.ShellExecute(target, "", directory, "open", 4);
            return null; // 桌面外壳未交还进程句柄，后续由官方窗口身份再确认。
        }
        finally
        {
            foreach (var item in objects)
                if (Marshal.IsComObject(item)) Marshal.ReleaseComObject(item);
        }
    }
}
