"""只在来源锁核验后的独立构建副本中应用最小适配。"""
from pathlib import Path
from shutil import copyfile
import json


def _change(file: Path, before: str, after: str) -> None:
    content = file.read_text(encoding="utf-8")
    if content.count(before) != 1:
        raise ValueError(f"官方电脑控制源码适配点不唯一，停止构建。{file.name}")
    file.write_text(content.replace(before, after), encoding="utf-8", newline="\n")


def apply(entry: Path) -> None:
    for file in sorted(Path(__file__).parent.glob("*.cs")):
        copyfile(file, entry / file.name)
    lock = Path(__file__).resolve().parents[3] / "config/dsh/cua-animator.lock.json"
    hashes = json.loads(lock.read_bytes())["files"]
    _change(entry / "ProgramAnimator.cs", "/*files*/", ",\n".join(
        f'[{json.dumps(name)}]="{digest}"' for name, digest in sorted(hashes.items())))
    # 入口仅接收私有继承管道。禁用共享服务命令行、无界日志与直接启动。
    (entry / "Program.cs").unlink()
    (entry / "NativeExceptionLog.cs").unlink()
    # 仅细分拒绝原因，保留原有完整性判断及持续观察识别的 PERMISSION_DENIED（权限拒绝）前缀。
    for suffix, message in (
        ("TARGET_UNKNOWN", "The window owner's process integrity level could not be determined"),  # 目标权限未知
        ("HELPER_UNKNOWN", "The CUA helper's process integrity level is unavailable"),  # 组件权限未知
        ("TARGET_HIGHER", "The window belongs to a process with higher privileges than the CUA helper"),  # 目标权限更高
    ):
        _change(entry / "Windows.cs", f'NativeFailure("PERMISSION_DENIED", "{message}',
                f'NativeFailure("PERMISSION_DENIED_{suffix}", "{message}')
    # 控件树与坐标沿用官方快照身份、窗口及几何变化校验。
    project = entry / "CuaWindows.csproj"
    _change(project, "</Project>", '  <ItemGroup><Reference Include="Microsoft.CSharp" /></ItemGroup>\n</Project>')
    path = entry / "DesktopExecutor.cs"
    _change(path, "internal Guid Connection", """internal Action? BeforeDelivery { get; set; }
    internal Action? BeforeLaunch { get; set; }
    internal nint? ActivateWindow { get; set; }
    internal bool ProjectObservation { get; set; }
    internal Guid Connection""")
    _change(path, "operation => operation.Perform());",
            """async operation => {
                state.BeforeDelivery?.Invoke();
                var target = operation.Pointer?.Target;
                if (target is { } point) ProgramAnimator.Point(state.Connection,point);
                try { return await operation.Perform(); }
                finally { if (target is { } end) ProgramAnimator.Settle(state.Connection,end.WindowId); }
            });""")
    _change(path, "case \"activate\":\n            {\n                var target = Windows.ShowTarget(app, WindowId(parameters), context)",
            "case \"activate\":\n            {\n                var target = Windows.ShowTarget(app, state.ActivateWindow ?? WindowId(parameters), context)")
    _change(path, "ShellLaunch.Launch(app.LaunchTarget)",
            "DesktopLaunch.Launch(app.LaunchTarget, state.BeforeLaunch)")
    _change(path, "showDiff, state.Notifications, context), cancellation));",
            "showDiff, state.Notifications, context, state.ProjectObservation), cancellation));")
    path = entry / "Accessibility.cs"
    _change(path, "AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsPasswordProperty,",
            "AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsPasswordProperty, AutomationElement.IsTextPatternAvailableProperty, AutomationElement.NativeWindowHandleProperty,")
    _change(path, "WindowNotifications? notifications, RequestContext context)",
            "WindowNotifications? notifications, RequestContext context, bool projectObservation = false)")
    _change(path, "var rows = new List<string>();",
            "var rows = new List<string>();\n        var projectNodes = projectObservation ? new List<object>() : null;\n        Func<int,object>? pendingNode = null;")
    # 官方遍历先保留节点，再输出带缩进的行。复用同次缓存，避免另读一棵变化中的树。
    _change(path, "rows.Add(row);", """rows.Add(row);
            if (pendingNode != null) {
                projectNodes!.Add(pendingNode((row.Length-row.TrimStart(' ').Length)/2));
                pendingNode = null;
            }""")
    _change(path, "elements.Add(runtimeId, new(element, target, center));",
            "elements.Add(runtimeId, new(element, target, center));\n                if(projectNodes!=null) pendingNode=depth=>DeviceBridge.Node(runtimeId,element,depth);")
    _change(path, "target.Observe(after);\n        return result;", """target.Observe(after);
        if (projectNodes is null) return result;
        return new { result.appHandle, result.windowId, result.focusedWindowId, result.snapshotId,
            result.tree, result.windows, result.truncated, result.hasUnreadableElements, projectNodes,
            changes = batch?.Notices is { } events && complete
                ? string.Join("\\n", events.Select(item => item.Kind + " " + item.Id?.Replace('/', '.'))) : "" };
        """)
    # 私有助手关闭输入静默策略。仍由官方队列串行动作、处理取消及释放。
    _change(entry / "InputGap.cs", "InputGapPolicy Activate, InputGapPolicy UseSystemInput",
            "InputGapPolicy? Activate, InputGapPolicy? UseSystemInput")
    path = entry / "Input.cs"
    # 字符投递无需修改键盘状态。仅复用同一线程、原窗口内已聚焦的接收者。
    _change(path, "=> WithWindowInputThread(window, context.Cancellation, (_, recipient) => recipient);",
            """{
        context.Cancellation.ThrowIfCancellationRequested();
        var thread = Win32.GetWindowThreadProcessId(window.Handle, out var pid);
        var info = new Win32.GuiThreadInfo { Size = (uint)Marshal.SizeOf<Win32.GuiThreadInfo>() };
        if (thread != 0 && window.IsCurrent && Win32.GetGUIThreadInfo(thread, ref info) && info.Focus != 0
            && (info.Focus == window.Handle || Win32.IsChild(window.Handle, info.Focus))
            && Win32.GetWindowThreadProcessId(info.Focus, out var recipientPid) == thread && pid == recipientPid)
            return info.Focus;
        return WithWindowInputThread(window, context.Cancellation, (_, recipient) => recipient);
    }""")
    # 按官方选定的接收者投递全部字符。等序列结束再报告全失败或部分失败。
    _change(path, "nint recipient = 0;\n            for (var index = 0; index < text.Length; index++)",
            "nint recipient = 0;\n            int delivered = 0;\n            for (var index = 0; index < text.Length; index++)")
    _change(path, "if (Win32.PostMessage(recipient, 0x0102u, (nuint)(ushort)character, (nint)1)) posted();",
            """if (Win32.PostMessage(recipient, 0x0102u, (nuint)(ushort)character, (nint)1))
                {
                    delivered++;
                    posted();
                }""")
    end = "await Task.Delay(TimeSpan.FromMilliseconds(context.Config.TextEventIntervalMs * 2), context.Cancellation);\n            }"
    _change(path, end, end + """
            if (delivered != text.Length)
                throw new NativeFailure(delivered == 0 ? "TEXT_NOT_POSTED" : "TEXT_PARTIAL", "Text delivery incomplete");""")
    # 点击或拖动中的某条消息被拒时，仍投递后续消息和抬键。按位与不会短路。
    failure = 'throw new NativeFailure("MOUSE_POST_FAILED", "Window message rejected");'
    for gesture in ("Click", "Drag"):
        source = path.read_text(encoding="utf-8")
        start = source.index(f"internal static Action Resolve{gesture}WindowMouse(")
        block = source[start:source.index("\n    }", start)]
        post = "PostWindowMouse(window, recipient,"
        hold = "HoldWindowModifiers(window, pressed);"
        release = "finally { ReleaseWindowModifiers(window, pressed); }"
        motion = "PostWindowMove(window, geometry, recipient,"
        if block.count(post) != 2 or block.count(motion) != (1 if gesture == "Click" else 2) or block.count(hold) != 1 or block.count(release) != 1:
            raise ValueError("请核对官方后台鼠标投递序列。")
        _change(path, block, block.replace(hold, "bool delivered = true;\n            " + hold)
                .replace(post, "delivered &= " + post)
                .replace(motion + " 0,", "delivered &= " + motion + " 0,")
                .replace(")) last = screen;", ")) last = screen; else delivered = false;")
                .replace(release, release + "\n            if (!delivered) " + failure))
    move = "PostWindowMove(window, geometry, recipient, capture?.Buttons ?? 0, screen, 0, context)"
    _change(path, move + ";", f"if (!{move}) {failure}")
    _change(path, "buttons, screen, 0, context)) return;", "buttons, screen, 0, context)) " + failure)
    # 复用官方释放回调。失败时保留按下状态，供原实例重试。
    _change(path, """try { return SendWindowKeyEvents(window, [(key.Key, key.Extended, false)], CancellationToken.None, recipient) != 0; }
                finally { window.PressedKeys.Remove(key.Key); }""",
            "return SendWindowKeyEvents(window, [(key.Key, key.Extended, false)], CancellationToken.None, recipient) != 0;")
    _change(path, "return PostWindowMouse(window, recipient, message, remaining, screen, 0, null);",
            """var sent = PostWindowMouse(window, recipient, message, remaining, screen, 0, null);
            if (sent) window.MouseCapture = remaining == 0 ? null : new WindowMouseCapture(recipient, remaining);
            return sent;""")
    _change(path, "finally { window.MouseCapture = remaining == 0 ? null : new WindowMouseCapture(recipient, remaining); }", "")
    _change(path, "var remaining = capture.Buttons & ~mask;\n        try", "var remaining = capture.Buttons & ~mask;")
    path = entry / "HeldInputs.cs"
    _change(path, "internal sealed class HeldInputs(", "internal sealed partial class HeldInputs(")
    # 锁定宿主已排除代理标签。只在同一观察窗口关联点击位置或键盘接收者，不保存按键内容。
    monitor = entry / "WindowInputMonitor.cs"
    _change(monitor, "Record(activity, target, time);",
            "Record(activity, target, time, (buttons & Press) != 0 ? position : null, false);")
    _change(monitor, "void Record(WindowActivity activity, nint target, long time)",
            "void Record(WindowActivity activity, nint target, long time, uint? point=null, bool keyboard=true)")
    _change(monitor, "activity.External(root, process, time);",
            "{ activity.External(root, process, time); SceneInput.Record(root,process,target,time,point,keyboard); }")
