using System.Text.Json;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    // 编译后的程序在离线构建阶段验证正式协议及拒绝路径，无屏幕、输入、应用或进程副作用。
    internal static int CheckProtocol()
    {
        if (!PrivateEntry.CheckConfig()) return 18;
        int Budget(string method, object? fields = null) =>
            PrivateEntry.RequestTimeout("desktop.execute", Json(new { method, @params = fields ?? new { } }));
        if (Budget("getState") != 4000 || Budget("screenshot") != 4000 || Budget("pressKey") != 4000 ||
            Budget("click") != 4000 || Budget("click", new { holdMs = 5000 }) != 9000 ||
            Budget("click", new { holdMs = 5000, clickCount = 2 }) != 14000 ||
            Budget("click", new { holdMs = 1 }) != 4001 || Budget("batch") != 30000 ||
            Budget("releaseProgram") != 60000 || Budget("releaseHeldInputs") != 60000 ||
            PrivateEntry.RequestTimeout("health", Json(new { })) != 60000) return 23;
        if (!IsDefaultFeedbackObservation("getState", Json(new {maxElements=2000,maxDepth=25})) ||
            IsDefaultFeedbackObservation("getState",Json(new {maxElements=2000,maxDepth=25,showDiff=true})) ||
            IsDefaultFeedbackObservation("getState",Json(new {maxElements=2000,maxDepth=25,includeMenus=true})) ||
            IsDefaultFeedbackObservation("getState",Json(new {maxElements=2000,maxDepth=25,details=true})) ||
            IsDefaultFeedbackObservation("getState",Json(new {maxElements=100,maxDepth=25})) ||
            IsDefaultFeedbackObservation("getState",Json(new {maxElements=2000,maxDepth=5}))) return 21;
        const string appHandle = "application", windowId = "123";
        Request("findApps", new { query = (string?)null, maxAppMatches = 1000 });
        Request("launchApp", new { appHandle });
        Request("show", new { appHandle, windowId });
        Request("activate", new { appHandle });
        Request("getState", new { appHandle, windowId, showDiff = true, includeMenus = true,
            details = false, maxElements = 500, maxDepth = 32 });
        Request("takeWindowActivity", new { });
        Request("click", new { appHandle, windowId, snapshotId = "1", elementId = "2", mouseButton = "middle", clickCount = 1, useSystemInput = false });
        Request("click", new { appHandle, windowId, x = 0, y = 0, mouseButton = "left", clickCount = 2, useSystemInput = false });
        Request("mouseMove", new { appHandle, windowId, snapshotId = "1", elementId = "2", useSystemInput = false });
        Request("click", new { appHandle, windowId, x = 0, y = 0, mouseButton = "left", useSystemInput = false });
        Request("drag", new { appHandle, windowId, fromX = 0, fromY = 0, toX = 50, toY = 50, durationMs = 300,
            steps = 20, mouseButton = "right", useSystemInput = true });
        Request("pressKey", new { appHandle, windowId, key = "a", modifiers = new[] { "ctrl" }, useSystemInput = false });
        Request("typeText", new { appHandle, windowId, text = "验证" });
        Request("paste", new { appHandle, windowId, text = "验证", maxClipboardBytes = 262144,
            pasteReadTimeoutMs = 2000, maxElements = 500, maxDepth = 32 });
        Request("scroll", new { appHandle, windowId, x = 1, y = 1, deltaLinesX = 0, deltaLinesY = 1 });
        Request("mouseMove", new { appHandle, windowId, x = 1, y = 1, useSystemInput = true });
        Request("performAction", new { appHandle, windowId, snapshotId = "1", elementId = "2",
            action = "Invoke.Invoke", argument = (string?)null });
        if (!CheckWatchProtocol()) return 19;
        if (!CheckMaterials() || !CheckProgramContract() || !CheckAuxiliary()) return 20;
        try { Request("launchApp", new { appHandle, arguments = "unsafe" }); return 11; }
        catch (NativeFailure) { }
        try { KeyChord.ModifiersForPress("delete", new[] { "ctrl", "alt" }); return 12; }
        catch (NativeFailure) { }
        // 旧上限以上仍可进入读帧流程；超过 1 MiB（兆字节）才因帧长拒绝。
        try { PrivateEntry.Read(new MemoryStream(new byte[] { 0, 4, 0, 1 })); return 22; }
        catch (EndOfStreamException) { }
        try { PrivateEntry.Read(new MemoryStream(new byte[] { 0, 16, 0, 1 })); return 13; }
        catch (InvalidDataException) { }
        try { PrivateEntry.Read(new MemoryStream(new byte[] { 0, 0, 0, 2, 123 })); return 14; }
        catch (EndOfStreamException) { }
        var document = PrivateEntry.Read(new MemoryStream(new byte[] { 0, 0, 0, 2, 123, 125 }));
        if (document?.ValueKind != JsonValueKind.Object) return 15;
        // 合成不响应取消的调用，超时可先回执，已完成的调用不误报。
        using var expired = new CancellationTokenSource();
        var slow = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        int notices = 0;
        var deadline = PrivateEntry.ReportTimeout(slow.Task, expired.Token, () => notices++);
        expired.Cancel();
        if (!deadline.Wait(2000) || notices != 1 || slow.Task.IsCompleted) return 24;
        slow.SetResult(true);
        PrivateEntry.ReportTimeout(slow.Task, expired.Token, () => notices++).GetAwaiter().GetResult();
        if (notices != 1) return 25;
        // 模拟管道断连。验证取消传递至在途动作，且先执行清理再返回。
        var close = new TaskCompletionSource<JsonElement?>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var timeout = new CancellationTokenSource(2000);
        bool cleaned = false;
        var action = PrivateEntry.RunExclusive(close.Task, timeout, async token =>
        {
            try { await Task.Delay(Timeout.Infinite, token); return new object(); }
            finally { cleaned = true; }
        });
        close.SetResult(null);
        try { action.GetAwaiter().GetResult(); return 16; }
        catch (EndOfStreamException) { }
        return cleaned && timeout.IsCancellationRequested ? 0 : 17;
    }
}
