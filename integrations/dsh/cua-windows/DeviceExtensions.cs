// 针对已复核窗口的项目原生扩展。显式前台输入仍然只走官方系统输入管线。
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Automation;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);

    private object ManageWindow(JsonElement request, WindowIdentity target, CancellationToken token)
    {
        var action = Text(request, "action");
        var id = target.Id;
        const uint preserve = 0x0004 | 0x0010 | 0x4000; // 不改层级、不激活、跨线程异步。
        int Number(string key) => request.GetProperty(key).GetInt32();
        var position = action == "move";
        var size = action == "resize";
        if (request.EnumerateObject().Any(f => f.Name is not ("action" or "windowId" or "hardware")
                && !(position && f.Name is "x" or "y") && !(size && f.Name is "width" or "height")))
            throw Reject("INVALID_ARGUMENT");
        int x = position ? Number("x") : 0, y = position ? Number("y") : 0;
        int width = size ? Number("width") : 0, height = size ? Number("height") : 0;
        if (size && (width < 1 || height < 1) || action is not ("move" or "resize" or "close" or "minimize" or "maximize" or "restore"))
            throw Reject("INVALID_ARGUMENT");
        token.ThrowIfCancellationRequested();
        state.BeforeDelivery!();
        var posted = action switch
        {
            "move" => SetWindowPos(id, 0, x, y, 0, 0, preserve | 1),
            "resize" => SetWindowPos(id, 0, 0, 0, width, height, preserve | 2),
            "close" => Win32.PostMessage(id, 0x0010, 0, 0),
            "minimize" => Win32.ShowWindowAsync(id, 6),
            "maximize" => Win32.ShowWindowAsync(id, 3),
            _ => Win32.ShowWindowAsync(id, 9)
        };
        if (!posted) { Dispatched = false; throw Reject("WINDOW_REJECTED"); }
        return new { action = "window_control:" + action, delivered = "posted", dispatched = true };
    }

    private async Task<object> ReplaceText(JsonElement request, AppState app, WindowState window, RequestContext context, string origin)
    {
        if (!app.Snapshots.TryGetValue(window.Id, out var snapshot)) throw Reject("STALE_SNAPSHOT");
        var key = Text(request, "elementId").Replace('.', '/');
        if (!request.TryGetProperty("text", out var text) || text.ValueKind != JsonValueKind.String ||
            text.GetString() is not { Length: <= 10000 } desired) throw Reject("INVALID_ARGUMENT");
        var token = context.Cancellation;
        var element = await context.Mta.Invoke(() =>
            Accessibility.Element(app, window, snapshot.Id, key, context).Element, token);
        string ReadBack()
        {
            RequireMember(element, window.Id, key);
            if (element.Current.IsPassword || !element.Current.IsEnabled ||
                !element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern) ||
                pattern is not ValuePattern field || field.Current.IsReadOnly) throw Reject("VALUE_UNAVAILABLE");
            return field.Current.Value;
        }
        var original = await context.Mta.Invoke(ReadBack, token);
        if (editValues.TryGetValue(origin, out var prior) && prior.TryGetValue(key, out var expectedDigest)
            && expectedDigest != ValueDigest(original)) throw Reject("VALUE_CHANGED");
        object Fields(string input) => new { appHandle = app.Handle,
            windowId = window.Id.ToString(System.Globalization.CultureInfo.InvariantCulture), snapshotId = snapshot.Id,
            elementId = key, action = "Value.SetValue", argument = input };
        var guard = state.BeforeDelivery!;
        void Expect(string expected)
        {
            var current = context.Mta.Invoke(ReadBack, token).GetAwaiter().GetResult();
            if (current != expected) throw Reject("VALUE_CHANGED");
            guard();
        }
        state.BeforeDelivery = () => Expect(original);
        try
        {
            var result = await Execute("performAction", Fields(desired), token);
            if (!Flag(result, "dispatched")) throw Reject("TEXT_UNCONFIRMED");
        }
        catch (NativeFailure failure) when (Dispatched && failure.Code is "INVALID_ARGUMENT" or "UNSUPPORTED"
            && Flag(request, "rollback") && original != desired && original.Length <= 10000 && !token.IsCancellationRequested)
        {
            // 只在明确拒绝且目标仍然精确等于本次写入时恢复。第三方修改、超时和断线均不追写。
            state.BeforeDelivery = () => Expect(desired);
            if (await context.Mta.Invoke(ReadBack, token) == desired)
            {
                await Execute("performAction", Fields(original), token);
                if (await context.Mta.Invoke(ReadBack, token) == original)
                    return new { dispatched = true, delivered = "uia", restored = true, textMatches = false };
            }
            throw;
        }
        bool? matches = null;
        try { matches = await context.Mta.Invoke(ReadBack, token) == desired; }
        catch (Exception error) when (CannotRead(error) || error is NativeFailure) { }
        if (matches is true && prior != null) prior[key] = ValueDigest(desired);
        return new { dispatched = true, delivered = "uia", restored = false, textMatches = matches };
    }

}
