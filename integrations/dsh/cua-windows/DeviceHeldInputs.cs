// 共用官方持续输入记录及释放顺序。项目只补充按设备程序指定目标释放和投递失败重试。
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed partial class HeldInputs
{
    internal bool ReleaseControl(Guid connection, string app, nint window, string name, bool keyboard, bool system)
    {
        lock (gate)
        {
            // 与官方鼠标松开分支一致。宿主可省略输入方式，优先释放原目标的系统按钮。
            if (!keyboard && !system)
                system = IsHeld(connection, app, window, name, false);
            var index = pressed.FindLastIndex(press => press.Connection == connection &&
                press.Target.AppHandle == app && press.Target.Window == window &&
                press.Keyboard == keyboard && press.Name == name && press.System == system);
            return index >= 0 && ReleaseAt(index);
        }
    }

    // 隔离自检走官方记录和回调，不向真实桌面发送输入。
    internal static bool CheckProgramRelease()
    {
        var owner = Guid.NewGuid();
        var other = Guid.NewGuid();
        var calls = 0;
        var fail = false;
        var held = new HeldInputs(_ =>
        {
            if (fail) throw new NativeFailure("INPUT_BLOCKED", "Fixture release rejected");
            calls++;
        });
        var key = new Win32.Input { Type = 1 };
        var target = new Target("fixture", 17);
        if (!held.Down(owner, target, 65, "a", key, key, CancellationToken.None) ||
            held.ReleaseControl(other, "fixture", 17, "a", true, true) ||
            held.ReleaseControl(owner, "fixture", 18, "a", true, true) ||
            held.ReleaseControl(owner, "fixture", 17, "a", true, false) || calls != 1) return false;
        fail = true;
        try { held.ReleaseControl(owner, "fixture", 17, "a", true, true); return false; }
        catch (NativeFailure error) when (error.Code == "INPUT_BLOCKED") { }
        // 窗口已销毁时，官方批量清理应丢弃后台记录，保留需要重试的系统按键。
        var background = new Target("fixture", 17, 18);
        held.RecordWindowEvent(owner, background, 66, "b", true, true,
            () => throw new NativeFailure("WINDOW_CHANGED", "Fixture window closed"));
        held.RecordWindowEvent(owner, background, 1, "left", false, true, () => false);
        try { held.Release(owner, CancellationToken.None); return false; }
        catch (NativeFailure error) when (error.Code == "INPUT_CLEANUP_FAILED") { }
        if (held.Get(owner).Length != 1) return false;
        fail = false;
        if (held.Get(owner).Length != 1 || !held.ReleaseControl(owner, "fixture", 17, "a", true, true) ||
            held.ReleaseControl(owner, "fixture", 17, "a", true, true) || held.Get(owner).Length != 0 || calls != 2) return false;

        // 同名后台记录稍后建立，省略输入方式时仍先释放系统按钮，再释放后台按钮。
        var mouse = new Win32.Input { Type = 0 };
        if (!held.Down(owner, target, 1, "left", mouse, mouse, CancellationToken.None)) return false;
        var posted = 0;
        held.RecordWindowEvent(owner, background, 1, "left", false, true, () => ++posted == 1);
        return !held.ReleaseControl(other, "fixture", 17, "left", false, false) &&
            !held.ReleaseControl(owner, "fixture", 18, "left", false, false) &&
            !held.ReleaseControl(owner, "other", 17, "left", false, false) &&
            held.ReleaseControl(owner, "fixture", 17, "left", false, false) && calls == 4 && posted == 0 &&
            held.ReleaseControl(owner, "fixture", 17, "left", false, false) && calls == 4 && posted == 1 &&
            !held.ReleaseControl(owner, "fixture", 17, "left", false, false) && held.Get(owner).Length == 0;
    }
}

internal sealed partial class DesktopExecutor
{
    internal Task<bool> ReleaseProgramControl(ClientState state, string app, nint window, string name,
        bool keyboard, bool system, CancellationToken token) =>
        sta.Invoke(_ => inputs.ReleaseControl(state.Connection, app, window, name, keyboard, system), token);

    internal Task ReleaseProgramInputs(ClientState state, CancellationToken token)
    {
        return sta.Invoke(() => { inputs.Release(state.Connection, token); }, token);
    }
}
