// 仅适配项目正式设备操作。官方执行流水线在真实输入之前再次检查目标，准备回执不代表授权。
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DesktopExecutor
{
    internal RequestContext Context(NativeConfig config, CancellationToken token)
        // 业务观察上下文不模拟外部用户输入。正式动作仍由官方执行器绑定连接。
        => new(config, token, mta, sta, _ => { }, inputs, null, Guid.Empty);
}

internal sealed partial class DeviceBridge(DesktopExecutor executor, ClientState state, NativeConfig config, string generation)
{
    private readonly Dictionary<nint, (WindowIdentity Target, long Until)> seen = [];
    private readonly Dictionary<nint, HashSet<string>> notices = [];
    // 原始观察票据独立于最近一次复核，不能因同窗重观或执行器换代延长寿命。
    private readonly Dictionary<string, (WindowIdentity Target, long Until)> tickets = new(StringComparer.Ordinal);

    // 仅记录最近完整快照的索引，不为持续观察持有第二份自动化对象。
    private readonly Dictionary<nint, (string Origin, string Snapshot, long Captured)> reusable = [];

    private void RequireOrigin(JsonElement args, WindowIdentity target)
    {
        if (!tickets.TryGetValue(Text(args, "origin"), out var issued) || issued.Target != target ||
            issued.Until <= Environment.TickCount64) throw Reject("STALE_SNAPSHOT");
    }

    internal Action<object>? PreviewTarget; // 已完成派发前复核的窗口身份
    internal bool Dispatched { get; private set; }

    private static NativeFailure Reject(string code) => new(code, code);
    private static string Text(JsonElement args, string key) =>
        args.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String ? field.GetString()! : "";
    private static bool Flag(JsonElement args, string key) =>
        args.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.True;
    private static int Limit(JsonElement args, string key, int fallback, int max) =>
        args.TryGetProperty(key, out var field) ? field.GetInt32() is var count && count > 0 && count <= max
            ? count : throw Reject("INVALID_ARGUMENT") : fallback;
    private static JsonElement Json(object value) => JsonSerializer.SerializeToElement(value, WireJson.Options);
    private static NativeRequest Request(string method, object fields)
        => NativeRequest.Parse(Json(new { id = Guid.NewGuid().ToString("N"), method, @params = fields }));

    private async Task<JsonElement> Execute(string method, object fields, CancellationToken token)
        => Json(await executor.Execute(Request(method, fields), state, config, token, _ => { }));

    internal async Task<object> Dispatch(string op, JsonElement args, CancellationToken token)
    {
        Dispatched = false;
        state.BeforeDelivery = null;
        state.ActivateWindow = null;
        if(op=="health")return new {session_id=Applications.SessionId,materials_ready=true};
        if (op != "desktop.execute" && (op != "cua.watch" || !Flag(args, "close"))) DesktopSession.RequireInteractive();
        try
        {
            switch (op)
            {
                case "apps" or "clipboard" or "process" or "notify" or "material.metadata":return await Auxiliary(op,args,token);
                case "desktop.execute": return await ProgramDispatch(args, token);
                case "cua.health":
                    var capabilities = await Execute("getCapabilities", new { }, token);
                    if (!Flag(capabilities.GetProperty("permissions"), "accessibility")) throw Reject("SESSION_LOCKED");
                    return new { generation, version = 1, capability_version = 8 };
                case "readText" or "readTable": return await ReadMaterial(op, args, token);
                case "cua.visual": return BindVisual(args, token);
                case "cua.watch": return await Watch(args, token);
                case "tree": return await Read(args, token);
                case "windows": return await Enumerate(token);
                default: throw Reject("INVALID_ARGUMENT");
            }
        }
        finally { state.BeforeDelivery = null; state.ActivateWindow = null; }
    }

    [DllImport("user32.dll", EntryPoint = "GetClassNameW", CharSet = CharSet.Unicode)]
    private static extern int GetClass(nint window, StringBuilder text, int size);
    [DllImport("user32.dll")] private static extern bool IsZoomed(nint window);
    private sealed record WindowIdentity(nint Id, uint Pid, string Path, string Title, string Class,
        int X, int Y, int Width, int Height)
    {
        internal static WindowIdentity Read(nint id)
        {
            var kind = new StringBuilder(256);
            var title = new StringBuilder(Math.Min(Win32.GetWindowTextLength(id), 32767) + 1);
            Win32.GetWindowText(id, title, title.Capacity);
            if (Win32.GetWindowThreadProcessId(id, out var pid) == 0 ||
                GetClass(id, kind, kind.Capacity) == 0 || !Win32.GetWindowRect(id, out var r))
                throw Reject("WINDOW_CHANGED");
            return new(id, pid, Applications.RunningExecutable(checked((int)pid)), title.ToString(), kind.ToString(),
                r.Left, r.Top, r.Width, r.Height);
        }

        internal void Require(JsonElement expected)
        {
            var r = expected.GetProperty("rect");
            if (expected.GetProperty("windowId").GetInt64() != (long)Id ||
                expected.GetProperty("processId").GetUInt32() != Pid ||
                !string.Equals(Text(expected, "executablePath"), Path, StringComparison.OrdinalIgnoreCase) ||
                Text(expected, "title") != Title || Text(expected, "className") != Class ||
                r.GetProperty("x").GetInt32() != X || r.GetProperty("y").GetInt32() != Y ||
                r.GetProperty("width").GetInt32() != Width || r.GetProperty("height").GetInt32() != Height)
                throw Reject("WINDOW_CHANGED");
        }
        internal object Describe() => new { windowId = (long)Id, processId = Pid, executablePath = Path,
            title = Title, className = Class, rect = new { x = X, y = Y, width = Width, height = Height },
            foreground = Win32.GetForegroundWindow() == Id, visible = Win32.IsWindowVisible(Id),
            minimized = Win32.IsIconic(Id), maximized = IsZoomed(Id) };
    }

    // 补齐跨协议的进程、可执行文件、位置和前台标识。
    private async Task<object> Enumerate(CancellationToken token)
    {
        // 官方窗口发现逐窗读取系统属性。在同一单线程单元内完成，避免每窗一次跨线程同步。
        var context = executor.Context(config, token);
        var report = await context.Sta.Invoke(_ => DesktopWindows.Observe(context), token);
        var windows = new List<object>();
        foreach (var row in report.Windows)
        {
            token.ThrowIfCancellationRequested();
            try { windows.Add(WindowIdentity.Read(row.Handle).Describe()); }
            catch (NativeFailure) { /* 已消失或无法读取身份的窗口不颁发操作引用。 */ }
        }
        return windows;
    }

    private (AppState, WindowState, WindowGeometry) Resolve(WindowIdentity target, RequestContext context)
    {
        var resolved = DesktopWindows.ResolveWindow(target.Id, context);
        if (resolved == null || resolved.ProcessId != target.Pid || !DesktopWindows.Eligible(target.Id))
            throw Reject("WINDOW_CHANGED");
        var app = state.Apps.Values.FirstOrDefault(item => item.AppId == resolved.AppId);
        if (app == null)
        {
            if (state.Apps.Count >= 16)
            {
                var oldest = state.Apps.First();
                state.Apps.Remove(oldest.Key);
                oldest.Value.Dispose();
            }
            app = new AppState(Guid.NewGuid().ToString("N"), resolved.AppId, resolved.ProcessName,
                ApplicationAuthorization.Create(resolved.AppId, resolved.ProcessName, target.Path), true, target.Path);
            state.Apps.Add(app.Handle, app);
        }
        var window = Windows.Resolve(app, target.Id, context);
        window.RequireControl();
        return (app, window, window.Geometry(app, context));
    }

    // 观察原值仅保留摘要，不能将正文送入诊断或授权资料。
    private readonly Dictionary<string,Dictionary<string,string>> editValues = [];
    private static string ValueDigest(string text)
    {
        using var sha = System.Security.Cryptography.SHA256.Create();
        return Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(text)));
    }

    private string Issue(WindowIdentity target)
    {
        if (seen.Count >= 64) seen.Clear();
        var deadline = Environment.TickCount64 + 30_000;
        seen[target.Id] = (target, deadline);
        if (tickets.Count >= 256)
        {
            var key = tickets.OrderBy(entry => entry.Value.Until).First().Key;
            tickets.Remove(key);
            editValues.Remove(key);
        }
        var origin = Guid.NewGuid().ToString("N");
        tickets[origin] = (target, deadline);
        return origin;
    }

    // 只用同帧窗口身份登记几何和原始票据，画布或自动化提供方失效时不重新遍历控件树。
    private object BindVisual(JsonElement args, CancellationToken token)
    {
        var id = checked((nint)args.GetProperty("windowId").GetInt64());
        var target = WindowIdentity.Read(id);
        target.Require(args);
        var (_, window, geometry) = Resolve(target, executor.Context(config, token));
        if (WindowIdentity.Read(id) != target) throw Reject("WINDOW_CHANGED");
        window.Observe(geometry);
        return new { generation, origin = Issue(target), activity = new { windowId = (long)id, sources = Array.Empty<string>() } };
    }

    private async Task<object> Read(JsonElement args, CancellationToken token)
    {
        var id = checked((nint)args.GetProperty("windowId").GetInt64());
        var target = WindowIdentity.Read(id);
        target.Require(args);
        var (app, _, _) = Resolve(target, executor.Context(config, token));
        var showDiff = Flag(args, "showDiff");
        var hit=SceneInput.Take(id,target.Pid);
        JsonElement result;
        state.ProjectObservation = true;
        try
        {
            result = await Execute("getState", new { appHandle = app.Handle,
                windowId = id.ToString(CultureInfo.InvariantCulture), showDiff, includeMenus = true, details = false,
                maxElements = Limit(args, "maxElements", 500, 10000), maxDepth = Limit(args, "maxDepth", 32, 100) }, token);
        }
        finally { state.ProjectObservation = false; }
        if (WindowIdentity.Read(id) != target) throw Reject("WINDOW_CHANGED");
        var origin = Issue(target);
        var capturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (app.Snapshots.TryGetValue(id, out var observed))
        {
            var values = new Dictionary<string,string>();
            foreach (var pair in observed.Elements)
            {
                var element = pair.Value.Element;
                try
                {
                    if (element.GetCachedPropertyValue(AutomationElement.IsPasswordProperty,true) is false &&
                        element.GetCachedPropertyValue(ValuePattern.ValueProperty,true) is string text)
                        values[pair.Key] = ValueDigest(text);
                }
                catch (InvalidOperationException) { } // 无缓存值时仍可使用视觉观察。
            }
            editValues[origin] = values;
        }
        reusable.Remove(id);
        if (!Flag(result, "truncated") && !Flag(result, "hasUnreadableElements"))
        {
            if (reusable.Count >= 64) reusable.Remove(reusable.Keys.First());
            reusable[id] = (origin, Text(result, "snapshotId"), capturedAt);
        }
        var activity = await Execute("takeWindowActivity", new { }, token);
        foreach (var row in activity.EnumerateArray())
        {
            if (!nint.TryParse(Text(row, "windowId"), CultureInfo.InvariantCulture, out var handle)) continue;
            if (!notices.TryGetValue(handle, out var sources))
            {
                if (notices.Count >= 64) notices.Clear();
                notices[handle] = sources = new();
            }
            sources.Add(Text(row, "source"));
        }
        var recent = notices.GetValueOrDefault(id)?.ToArray() ?? [];
        notices.Remove(id);
        if(showDiff)SceneInput.Arm(id,target.Pid,result.GetProperty("projectNodes"));
        var publicNodes=result.GetProperty("projectNodes").EnumerateArray().Select(node=>node.EnumerateObject()
            .Where(field=>field.Name!="receiver"&&(showDiff||field.Name!="editProof"))
            .ToDictionary(field=>field.Name,field=>field.Value)).ToArray();
        return new { elements = publicNodes, cua = new { generation,
            origin, capturedAt, changes = showDiff ? Text(result, "changes") : "",
            truncated = Flag(result, "truncated"), incomplete = Flag(result, "hasUnreadableElements"),
            activity = new { windowId = (long)id, sources = recent, hit } } };
    }

    // 从同一次官方缓存遍历生成结构化资料，不反向解析展示字符串。
    internal static object Node(string runtime, AutomationElement element, int depth)
    {
        object Value(AutomationProperty property) => element.GetCachedPropertyValue(property, true);
        var r = Value(AutomationElement.BoundingRectangleProperty) is System.Windows.Rect rect && !rect.IsEmpty
            ? rect : new System.Windows.Rect();
        var type = Value(AutomationElement.ControlTypeProperty) as ControlType;
        var available = PatternActions.Patterns.Where(pattern => Value(pattern.Available) is true).ToArray();
        return new { elementId = runtime.Replace('/', '.'), controlType = type?.ProgrammaticName.Split('.').Last() ?? "Other",
            depth, receiver=Value(AutomationElement.NativeWindowHandleProperty) as int?,
            selected=Value(SelectionItemPattern.IsSelectedProperty) as bool?,
            expanded=Value(ExpandCollapsePattern.ExpandCollapseStateProperty) is ExpandCollapseState expand ? expand.ToString():null,
            toggle=Value(TogglePattern.ToggleStateProperty) is ToggleState toggle ? toggle.ToString():null,
            editProof=type==ControlType.Edit && Value(AutomationElement.IsPasswordProperty) is false &&
                Value(ValuePattern.ValueProperty) is string text ? ValueDigest(text):null,
            name = Value(AutomationElement.IsPasswordProperty) is true ? "" : Value(AutomationElement.NameProperty) as string ?? "",
            automationId = Value(AutomationElement.AutomationIdProperty) as string ?? "",
            enabled = Value(AutomationElement.IsEnabledProperty) is true,
            rect = new { x = Convert.ToInt32(r.X), y = Convert.ToInt32(r.Y), width = Convert.ToInt32(r.Width),
                height = Convert.ToInt32(r.Height) },
            patterns = available.Select(pattern => pattern.Name switch {
                "SelectionItem" => "selection-item", "ExpandCollapse" => "expand-collapse",
                _ => pattern.Name.ToLowerInvariant() }).ToArray(),
            actions = available.SelectMany(pattern => pattern.Actions.Select(action => action.Name)).ToArray() };
    }
}
