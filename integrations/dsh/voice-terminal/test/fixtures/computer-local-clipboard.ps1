param([string]$FixtureDesktop, [string]$FixtureStation, [switch]$HoldClipboard, [int]$HolderParent)
# FixtureDesktop（本轮唯一测试桌面）、FixtureStation（父进程核对的非交互窗口站）。
# HoldClipboard（独立占用进程）、HolderParent（所属夹具进程编号）。
# 非交互窗口站与用户桌面的剪贴板分离；同一登录会话会复用该站，整轮持有跨进程互斥锁。
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class FixtureDesktop {
    [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateWindowStation(string name, uint flags, uint access, IntPtr attributes);
    [DllImport("user32", SetLastError=true)]
    static extern bool SetProcessWindowStation(IntPtr station);
    [DllImport("user32", SetLastError=true)] static extern bool CloseWindowStation(IntPtr station);
    [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr attributes);
    [DllImport("user32", SetLastError=true)] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder value, uint size, out uint needed);

    [DllImport("user32", SetLastError=true)] static extern bool OpenClipboard(IntPtr window);
    [DllImport("user32")] static extern IntPtr GetOpenClipboardWindow();
    [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateWindowEx(uint extended, string className, string name, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);
    [DllImport("user32", SetLastError=true)] static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32")] static extern bool CloseClipboard();
    [DllImport("user32")] static extern int CountClipboardFormats();
    [DllImport("user32")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32")] static extern bool EmptyClipboard();
    [DllImport("kernel32")] static extern IntPtr GlobalLock(IntPtr data);
    [DllImport("kernel32")] static extern bool GlobalUnlock(IntPtr data);

    static void OpenTestClipboard(string stage) {
        for (int attempt = 0; ; attempt++) {
            if (OpenClipboard(IntPtr.Zero)) return;
            int code = Marshal.GetLastWin32Error();
            if (attempt == 4) throw new Win32Exception(code, stage + " OpenClipboard（打开剪贴板）失败，系统错误码 " + code);
            System.Threading.Thread.Sleep(40);
        }
    }

    // 仅在非交互窗口站且剪贴板为空时运行，结束时持锁清理本轮的唯一合成标记。
    public static void ClearOwned(string[] markers) {
        OpenTestClipboard("清理测试标记时");
        try {
            IntPtr data = GetClipboardData(13);
            IntPtr text = data == IntPtr.Zero ? IntPtr.Zero : GlobalLock(data);
            bool ours = false;
            if (text != IntPtr.Zero) {
                try { ours = Array.IndexOf(markers, Marshal.PtrToStringUni(text)) >= 0; } finally { GlobalUnlock(data); }
            }
            if (!ours && CountClipboardFormats() != 0) throw new InvalidOperationException("清理测试剪贴板时发现非本轮内容");
            if (ours && !EmptyClipboard()) throw new Win32Exception();
            if (CountClipboardFormats() != 0) throw new InvalidOperationException("清理测试剪贴板后仍有格式残留");
        } finally { CloseClipboard(); }
    }

    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Startup {
        public int size; public string reserved, desktop, title;
        public int x,y,width,height,cols,rows,fill,flags; public short show,extraSize;
        public IntPtr extra, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string exe, System.Text.StringBuilder command, IntPtr procAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory,
        ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
    [DllImport("kernel32")] static extern IntPtr GetStdHandle(int number);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32")] static extern uint GetCurrentProcessId();
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("user32")] static extern IntPtr GetThreadDesktop(uint id);
    static ProcessInfo holder; // holder（独立占用进程的句柄及编号）。
    static string holderDirectory; // holderDirectory（本轮占用同步文件目录）。

    static string Name(IntPtr handle, string objectName) {
        var value = new System.Text.StringBuilder(256);
        uint needed;
        if (!GetUserObjectInformation(handle, 2, value, 512, out needed)) {
            int code = Marshal.GetLastWin32Error();
            throw new Win32Exception(code, "读取" + objectName + "名称失败，系统错误码 " + code);
        }
        return value.ToString();
    }
    public static int Run(string exe, string script) {
        IntPtr original = GetProcessWindowStation();
        IntPtr originalDesktop = GetThreadDesktop(GetCurrentThreadId());
        // 普通用户只能由系统按登录会话命名窗口站；已有站仍须与其他夹具串行访问。
        IntPtr station = CreateWindowStation(null, 0, 0xF037F, IntPtr.Zero);
        if (station == IntPtr.Zero) throw new Win32Exception();
        IntPtr desktop = IntPtr.Zero;
        try {
            string stationName = Name(station, "父进程窗口站");
            if (!stationName.StartsWith("Service-0x", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("拒绝在交互窗口站运行剪贴板夹具");
            if (!SetProcessWindowStation(station)) throw new Win32Exception();
            string name = "VoxLockFixture-" + Guid.NewGuid().ToString("N");
            desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0xF01FF, IntPtr.Zero);
            if (desktop == IntPtr.Zero) throw new Win32Exception();
            var start = new Startup { size = Marshal.SizeOf(typeof(Startup)), desktop = stationName + @"\" + name,
                flags = 0x100, input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12) };
            foreach (IntPtr pipe in new[] {start.input, start.output, start.error})
                if (!SetHandleInformation(pipe, 1, 1)) throw new Win32Exception();
            var cmd = new System.Text.StringBuilder("\"" + exe + "\" -NoProfile -STA -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\" -FixtureDesktop " + name + " -FixtureStation " + stationName);
            ProcessInfo info;
            if (!CreateProcess(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x08000000, IntPtr.Zero, null, ref start, out info))
                throw new Win32Exception();
            try {
                if (WaitForSingleObject(info.process, 0xffffffff) != 0) throw new Win32Exception();
                int code;
                if (!GetExitCodeProcess(info.process, out code)) throw new Win32Exception();
                return code;
            } finally { CloseHandle(info.process); CloseHandle(info.thread); }
        } finally {
            bool restoredStation = SetProcessWindowStation(original);
            int stationError = restoredStation ? 0 : Marshal.GetLastWin32Error();
            bool restoredDesktop = GetThreadDesktop(GetCurrentThreadId()) == originalDesktop || SetThreadDesktop(originalDesktop);
            int desktopError = restoredDesktop ? 0 : Marshal.GetLastWin32Error();
            bool closedDesktop = desktop == IntPtr.Zero || CloseDesktop(desktop);
            int closeDesktopError = closedDesktop ? 0 : Marshal.GetLastWin32Error();
            bool closedStation = CloseWindowStation(station);
            int closeStationError = closedStation ? 0 : Marshal.GetLastWin32Error();
            if (!restoredStation || !restoredDesktop || !closedDesktop || !closedStation)
                throw new InvalidOperationException("清理测试桌面句柄失败：恢复站=" + stationError + "，恢复桌面=" + desktopError
                    + "，关闭桌面=" + closeDesktopError + "，关闭站=" + closeStationError);
        }
    }
    static void VerifyIdentity(string desktop, string station) {
        if (String.IsNullOrEmpty(station) || !station.StartsWith("Service-0x", StringComparison.OrdinalIgnoreCase)
            || Name(GetProcessWindowStation(), "测试窗口站") != station
            || Name(GetThreadDesktop(GetCurrentThreadId()), "测试桌面") != desktop)
            throw new InvalidOperationException("Unexpected test desktop");
    }
    public static void RunFixture(string desktop, string station, string[] markers, Action run) {
        VerifyIdentity(desktop, station);
        using (var serial = new System.Threading.Mutex(false, @"Local\VoxLockClipboardFixture-" + station)) {
            bool acquired = false;
            try {
                try { acquired = serial.WaitOne(30000); }
                catch (System.Threading.AbandonedMutexException) { acquired = true; }
                if (!acquired) throw new TimeoutException("等待其他剪贴板夹具释放共享窗口站超时");
                OpenTestClipboard("初始化测试窗口站时");
                try {
                    if (CountClipboardFormats() != 0) throw new InvalidOperationException("Test station clipboard is occupied");
                } finally { CloseClipboard(); }
                try { run(); }
                finally {
                    try { StopContentionTest(); }
                    finally { ClearOwned(markers); }
                }
            } finally { if (acquired) serial.ReleaseMutex(); }
        }
    }
    // 独立进程持有系统剪贴板；同进程线程不能代表其他程序的争用。
    public static void StartContentionTest(string directory, string exe, string script, string desktop, string station) {
        holderDirectory = directory;
        var start = new Startup { size = Marshal.SizeOf(typeof(Startup)), desktop = station + @"\" + desktop };
        var cmd = new System.Text.StringBuilder("\"" + exe + "\" -NoProfile -STA -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\" -FixtureDesktop " + desktop + " -FixtureStation " + station + " -HoldClipboard -HolderParent " + GetCurrentProcessId());
        if (!CreateProcess(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref start, out holder))
            throw new Win32Exception();
    }
    static void StopContentionTest() {
        if (holder.process == IntPtr.Zero) return;
        try {
            System.IO.File.WriteAllText(System.IO.Path.Combine(holderDirectory, "clipboard-holder-stop"), "stop");
            uint status = WaitForSingleObject(holder.process, 5000);
            if (status != 0) {
                if (status == 258) { TerminateProcess(holder.process, 1); WaitForSingleObject(holder.process, 5000); }
                throw new InvalidOperationException("独立剪贴板占用进程未按时退出");
            }
            int code;
            if (!GetExitCodeProcess(holder.process, out code)) throw new Win32Exception();
            if (code != 0) throw new InvalidOperationException("独立剪贴板占用进程失败：" + code);
        } finally {
            CloseHandle(holder.process); CloseHandle(holder.thread); holder = new ProcessInfo();
        }
    }
    public static void Hold(string directory, string desktop, string station, int parentId) {
        VerifyIdentity(desktop, station);
        string request = System.IO.Path.Combine(directory, "hold-clipboard");
        string ready = System.IO.Path.Combine(directory, "clipboard-held");
        string stop = System.IO.Path.Combine(directory, "clipboard-holder-stop");
        IntPtr parent = OpenProcess(0x00100000, false, parentId);
        if (parent == IntPtr.Zero) throw new Win32Exception();
        try {
            var elapsed = System.Diagnostics.Stopwatch.StartNew();
            while (!System.IO.File.Exists(request)) {
                if (System.IO.File.Exists(stop) || elapsed.Elapsed.TotalSeconds > 45 || WaitForSingleObject(parent, 0) != 258) return;
                System.Threading.Thread.Sleep(10);
            }
            if (WaitForSingleObject(parent, 0) != 258) return;
            IntPtr window = CreateWindowEx(0, "STATIC", "VoxLockClipboardHolder", 0, 0, 0, 0, 0,
                new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
            if (window == IntPtr.Zero) throw new Win32Exception();
            try {
                if (!OpenClipboard(window)) throw new Win32Exception();
                try {
                    if (GetOpenClipboardWindow() != window) throw new InvalidOperationException("未取得独立测试窗口的剪贴板占用权");
                    System.IO.File.WriteAllText(ready, "held");
                    elapsed.Restart();
                    while (System.IO.File.Exists(request) && !System.IO.File.Exists(stop)
                           && elapsed.Elapsed.TotalSeconds < 10 && WaitForSingleObject(parent, 0) == 258)
                        System.Threading.Thread.Sleep(10);
                } finally { CloseClipboard(); System.IO.File.Delete(ready); }
            } finally { DestroyWindow(window); }
        } finally { CloseHandle(parent); }
    }
}
"@
try {
    if (!$FixtureDesktop) {
        exit [FixtureDesktop]::Run([Diagnostics.Process]::GetCurrentProcess().MainModule.FileName, $PSCommandPath)
    }
    if ($HoldClipboard) {
        [FixtureDesktop]::Hold($env:VOXLOCK_FIXTURE_CONTENTION_DIR, $FixtureDesktop, $FixtureStation, $HolderParent)
        exit 0
    }
    $markers = @($env:VOXLOCK_FIXTURE_CLIPBOARD)
    if ($env:VOXLOCK_FIXTURE_CLIPBOARD_VARIANTS) {
        # Windows PowerShell 5.1（系统脚本环境）保留 JSON 数组对象，逐项展开后再传入字符串数组。
        foreach ($marker in (ConvertFrom-Json $env:VOXLOCK_FIXTURE_CLIPBOARD_VARIANTS)) { $markers += [string]$marker }
    }
    [FixtureDesktop]::RunFixture($FixtureDesktop, $FixtureStation, [string[]]$markers, {
        if ($env:VOXLOCK_FIXTURE_CONTENTION_DIR) {
            [FixtureDesktop]::StartContentionTest($env:VOXLOCK_FIXTURE_CONTENTION_DIR,
                [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName, $PSCommandPath, $FixtureDesktop, $FixtureStation)
        }
        & (Join-Path $PSScriptRoot 'native-clipboard-bridge.ps1') -Helper $env:VOXLOCK_FIXTURE_DEVICE_HELPER
    })
} catch {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    exit 1
}
