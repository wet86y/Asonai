// 持续结构订阅只保留只读控件。注册、读取、撤销均归原生自动化线程，不触碰操作快照。
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Automation;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    private readonly Dictionary<string, StructureWatch> watches = new();
    // 配对端关闭可能先于在途读取送达。仅保留有界的退役编号，不允许迟到读取重建订阅。
    private readonly Dictionary<string, long> retiredWatches = new();
    private System.Threading.Timer? sweep;
    private int sweeping;

    private void ExpireWatches(bool all)
    {
        foreach (var key in watches.Where(pair => all || pair.Value.Expires <= Environment.TickCount64)
                                   .Select(pair => pair.Key).ToArray())
        {
            watches[key].Dispose();
            watches.Remove(key);
        }
    }

    private async Task SweepWatches()
    {
        if (Interlocked.Exchange(ref sweeping, 1) != 0) return;
        try
        {
            await executor.Context(config, CancellationToken.None).Mta.Invoke(() =>
            {
                ExpireWatches(false);
                return true;
            }, CancellationToken.None);
        }
        catch (InvalidOperationException) { /* 退出时队列已关闭。 */ }
        finally { Interlocked.Exchange(ref sweeping, 0); }
    }

    internal async Task CloseWatches()
    {
        sweep?.Dispose();
        await executor.Context(config, CancellationToken.None).Mta.Invoke(() =>
        {
            ExpireWatches(true);
            return true;
        }, CancellationToken.None);
    }

    private sealed record WatchScope(string Element, string Property);

    private WatchScope ReadScope(JsonElement args)
    {
        var id = Text(args, "elementId");
        var property = Text(args, "property");
        if (id.Length == 0)
        {
            if (args.TryGetProperty("elementId", out _) || args.TryGetProperty("property", out _)
                || args.TryGetProperty("generation", out _)) throw Reject("INVALID_ARGUMENT");
            return new("", "");
        }
        if (Text(args, "generation") != generation) throw Reject("STALE_GENERATION");
        if (args.TryGetProperty("property", out _) && property.Length == 0) throw Reject("INVALID_ARGUMENT");
        if (id.Length > 512 || id.Split('.').Any(part => !int.TryParse(part, out _)) ||
            property is not ("" or "name" or "value" or "enabled" or "focused" or "selected" or "toggle" or "expansion"))
            throw Reject("INVALID_ARGUMENT");
        return new(id.Replace('.', '/'), property);
    }

    // 控件必须来自该原生实例最近的正式观察。丢失时不回退到窗口订阅。
    private AutomationElement WatchRoot(WindowIdentity target, WatchScope scope)
    {
        if (scope.Element.Length == 0) return AutomationElement.FromHandle(target.Id);
        foreach (var app in state.Apps.Values)
        {
            if (app.Snapshots.TryGetValue(target.Id, out var snapshot)
                && snapshot.Elements.TryGetValue(scope.Element, out var reference)
                && reference.Window.ProcessId == target.Pid && reference.Window.Handle == target.Id)
                return reference.Element;
        }
        throw Reject("CONTROL_CHANGED");
    }

    private async Task<object> Watch(JsonElement args, CancellationToken token)
    {
        // 观察代理的短引用由服务端映射为只读监听中的原生身份。
        // 独立读取在原受托根内执行，不写入操作快照。
        if (args.TryGetProperty("query", out var query))
        {
            return await executor.Context(config, token).Mta.Invoke<object>(() =>
            {
                ExpireWatches(false);
                if (!watches.TryGetValue(Text(args, "watchId"), out var owner))
                    throw Reject("WATCH_CLOSED");
                var result = owner.Query(Text(query, "elementId"), Text(query, "property"), token);
                DesktopSession.RequireInteractive();
                return result;
            }, token);
        }
        if (args.TryGetProperty("inspect", out var queries))
        {
            if (queries.GetArrayLength() is < 1 or > 16) throw Reject("INVALID_ARGUMENT");
            return await executor.Context(config, token).Mta.Invoke<object>(() =>
            {
                var id = checked((nint)args.GetProperty("windowId").GetInt64());
                var target = WindowIdentity.Read(id);
                if (target.Pid != args.GetProperty("processId").GetUInt32() || target.Class != Text(args, "className")
                    || !DesktopWindows.Eligible(id)) throw Reject("WINDOW_CHANGED");
                var items = new List<object>();
                foreach (var query in queries.EnumerateArray())
                {
                    var scope = ReadScope(query);
                    if (scope.Element.Length == 0) throw Reject("CONTROL_CHANGED");
                    using var view = new StructureWatch(target, scope, WatchRoot(target, scope), subscribe:false);
                    items.Add(view.Read(token, ""));
                }
                DesktopSession.RequireInteractive();
                if (WindowIdentity.Read(id) != target) throw Reject("WINDOW_CHANGED");
                return new { items };
            }, token);
        }
        var key = Text(args, "watchId");
        var close = Flag(args, "close");
        if (!Guid.TryParseExact(key, "N", out _) || args.EnumerateObject().Any(f => close
            ? f.Name is not ("watchId" or "close")
            : f.Name is not ("watchId" or "stamp" or "seed" or "windowId" or "processId" or "className" or "elementId" or "generation" or "property")))
            throw Reject("INVALID_ARGUMENT");
        return await executor.Context(config, token).Mta.Invoke<object>(() =>
        {
            ExpireWatches(false);
            watches.TryGetValue(key, out var watch);
            var now = Environment.TickCount64;
            foreach (var retired in retiredWatches.Where(item => item.Value <= now).Select(item => item.Key).ToArray())
                retiredWatches.Remove(retired);
            if (close)
            {
                if (retiredWatches.Count >= 1024) retiredWatches.Remove(retiredWatches.First().Key);
                retiredWatches[key] = now + 120000;
                watch?.Dispose();
                watches.Remove(key);
                return new { closed = true };
            }
            if (retiredWatches.ContainsKey(key)) throw Reject("WATCH_CLOSED");
            try
            {
                var id = checked((nint)args.GetProperty("windowId").GetInt64());
                var target = WindowIdentity.Read(id);
                var scope = ReadScope(args);
                if (watch != null && watch.Scope != scope) throw Reject("CONTROL_CHANGED");
                if (target.Pid != args.GetProperty("processId").GetUInt32() || target.Class != Text(args, "className") ||
                    !DesktopWindows.Eligible(id) || watch != null && !watch.Matches(target))
                {
                    throw Reject("WINDOW_CHANGED");
                }
                if (watch == null)
                {
                    if (watches.Count >= 8) throw Reject("WATCH_CAPACITY");
                    var resolved = DesktopWindows.ResolveWindow(id, executor.Context(config, token));
                    if (resolved == null || resolved.ProcessId != target.Pid) throw Reject("WINDOW_CHANGED");
                    new WindowState(resolved).RequireControl();
                    try { watch = new StructureWatch(target, scope, WatchRoot(target, scope)); }
                    catch (ElementNotAvailableException) { throw Reject("CONTROL_CHANGED"); }
                    // 仅匹配同实例、同目标、未过期的原始观察。中间重观或局部子树均按正常路径采集。
                    var seed = Text(args, "seed");
                    if (scope.Element == "" && reusable.TryGetValue(id, out var item) && item.Origin == seed
                        && tickets.TryGetValue(seed, out var ticket) && ticket.Target == target && ticket.Until > now)
                    {
                        foreach (var app in state.Apps.Values)
                            if (app.Snapshots.TryGetValue(id, out var snapshot) && snapshot.Id == item.Snapshot)
                            {
                                watch.Seed(snapshot, item.Captured);
                                break;
                            }
                    }
                    watches.Add(key, watch);
                    sweep ??= new System.Threading.Timer(stateObject => { _ = SweepWatches(); }, null, 5000, 5000);
                }
                var result = watch.Read(token, Text(args, "stamp"));
                if (!watch.Matches(WindowIdentity.Read(id))) throw Reject("WINDOW_CHANGED");
                DesktopSession.RequireInteractive();
                return result;
            }
            catch (Exception error)
            {
                watch?.Dispose();
                watches.Remove(key);
                if (error is ElementNotAvailableException) throw Reject("CONTROL_CHANGED");
                throw;
            }
        }, token);
    }

    private static bool CheckWatchProtocol()
    {
        if (StructureWatch.Due(1099, 1000, false) || !StructureWatch.Due(1100, 1000, false)
            || !StructureWatch.Due(1001, 1000, true) || StructureWatch.Due(1001, 0, true)
            || StructureWatch.Interval(true, 0, 1) != 5000 || StructureWatch.Interval(true, 3, 1) != 15000
            || StructureWatch.Interval(false, 3, 5) != 5000) return false;
        var first = new NotificationBuffer(2);
        var second = new NotificationBuffer(2);
        for (int i = 0; i < 1000; i++) first.Add(new("change", "a"));
        second.Add(new("change", "b"));
        if (first.Take().Notices?.Length != 1 || first.Take().Notices?.Length != 0) return false;
        foreach (var key in new[] { "a", "b", "c" }) first.Add(new("change", key));
        return first.Take().Notices == null && second.Take().Notices is [{ Id: "b" }];
    }

    private sealed class StructureWatch : IDisposable
    {
        private static readonly AutomationProperty[] Properties = [
            AutomationElement.ControlTypeProperty, AutomationElement.NameProperty, AutomationElement.IsEnabledProperty,
            AutomationElement.IsPasswordProperty, AutomationElement.HasKeyboardFocusProperty, ValuePattern.ValueProperty,
            SelectionItemPattern.IsSelectedProperty, RangeValuePattern.ValueProperty, TogglePattern.ToggleStateProperty,
            ExpandCollapsePattern.ExpandCollapseStateProperty, AutomationElement.AutomationIdProperty
        ];
        private readonly WindowIdentity target;
        private readonly AutomationElement root;
        private readonly CacheRequest cache = new() { TreeScope = TreeScope.Element };
        private readonly Stack<Action> cleanup = new();
        private readonly NotificationBuffer pending = new(128);
        private readonly Dictionary<string, (AutomationElement Element, Row Data)> rows = new();
        private readonly Dictionary<string, AutomationElement> detailReferences = new();
        private sealed record Row(string ControlType, string Name, bool Enabled, bool Focused, string Value,
            bool Selected, string Toggle, string Expansion, string ElementId = "", string ParentId = "",
            string AutomationId = "", string Readable = "");
        private long firstChange;
        private int urgent;
        private long calibrate;
        private string stamp = "";
        private int reliable;
        private int fallback = 1;
        private long capturedAt;
        private long checkedAt;
        private bool incomplete;
        private bool subscribed;
        private long signals;
        private long lastSignalAt;
        private long drainedSignalAt;
        private long drainedSignals;
        private string[] signalIds = [];
        private bool signalUnknown;
        internal long Expires { get; private set; }

        internal bool Matches(WindowIdentity next) => target.Id == next.Id && target.Pid == next.Pid &&
            target.Class == next.Class && target.Path == next.Path;

        private static bool Unavailable(Exception e) => e is InvalidOperationException or ElementNotAvailableException
            or COMException or NotSupportedException or ArgumentException or UnauthorizedAccessException;

        internal WatchScope Scope { get; }

        private void CheckRoot()
        {
            if (Scope.Element.Length != 0) RequireMember(root, target.Id, Scope.Element);
        }

        internal StructureWatch(WindowIdentity target, WatchScope scope, AutomationElement root, bool subscribe = true)
        {
            this.target = target;
            Scope = scope;
            this.root = root;
            CheckRoot();
            var fields = scope.Property switch
            {
                "name" => new[] { AutomationElement.NameProperty, AutomationElement.IsPasswordProperty },
                "value" => new[] { ValuePattern.ValueProperty, RangeValuePattern.ValueProperty, AutomationElement.IsPasswordProperty },
                "enabled" => new[] { AutomationElement.IsEnabledProperty },
                "focused" => new[] { AutomationElement.HasKeyboardFocusProperty },
                "selected" => new[] { SelectionItemPattern.IsSelectedProperty },
                "toggle" => new[] { TogglePattern.ToggleStateProperty },
                "expansion" => new[] { ExpandCollapsePattern.ExpandCollapseStateProperty },
                _ => Properties
            };
            foreach (var property in fields) cache.Add(property);
            if (scope.Property is "" or "value") cache.Add(AutomationElement.IsTextPatternAvailableProperty);
            if (!subscribe) return;
            var eventCache = new CacheRequest { TreeScope = TreeScope.Element, AutomationElementMode = AutomationElementMode.None };
            eventCache.Add(AutomationElement.RuntimeIdProperty);
            using var active = eventCache.Activate();
            StructureChangedEventHandler structure = (_, _) => Mark(null, false);
            AutomationPropertyChangedEventHandler changed = (sender, _) => Mark(sender, false);
            try
            {
                if (scope.Property.Length == 0)
                {
                    Automation.AddStructureChangedEventHandler(root, TreeScope.Subtree, structure);
                    cleanup.Push(() => Automation.RemoveStructureChangedEventHandler(root, structure));
                }
                var level = scope.Property.Length == 0 ? TreeScope.Subtree : TreeScope.Element;
                Automation.AddAutomationPropertyChangedEventHandler(root, level, changed, fields);
                cleanup.Push(() => Automation.RemoveAutomationPropertyChangedEventHandler(root, changed));
                subscribed = true;
            }
            catch (Exception error) when (Unavailable(error)) { Dispose(); return; }

            if (scope.Property.Length != 0 && scope.Property != "value") return;
            var events = new List<AutomationEvent> { TextPattern.TextChangedEvent, TextPattern.TextSelectionChangedEvent,
                SelectionItemPattern.ElementSelectedEvent, SelectionItemPattern.ElementAddedToSelectionEvent,
                SelectionItemPattern.ElementRemovedFromSelectionEvent, WindowPattern.WindowOpenedEvent, WindowPattern.WindowClosedEvent };
            // 通知只用于唤起目标复查，不将事件内的应用文案当作材料。
            if (AutomationEvent.LookupById(20035) is AutomationEvent notification) events.Add(notification);
            foreach (var evt in events)
            {
                if (scope.Property == "value" && evt != TextPattern.TextChangedEvent) continue;
                var fast = evt == WindowPattern.WindowOpenedEvent || evt == WindowPattern.WindowClosedEvent || evt.Id == 20035;
                AutomationEventHandler handler = (sender, _) => Mark(fast ? null : sender, fast);
                try
                {
                    Automation.AddAutomationEventHandler(evt, root, scope.Property == "" ? TreeScope.Subtree : TreeScope.Element, handler);
                    cleanup.Push(() => Automation.RemoveAutomationEventHandler(evt, root, handler));
                }
                catch (Exception error) when (Unavailable(error)) { /* 可选事件由属性和校准补足。 */ }
            }
        }

        private void Mark(object? sender, bool fast)
        {
            Interlocked.Increment(ref signals);
            Interlocked.Exchange(ref lastSignalAt, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            string? id = null;
            try { id = WindowNotifications.Id((sender as AutomationElement)?.GetCachedPropertyValue(
                AutomationElement.RuntimeIdProperty, true) as int[]); }
            catch (Exception error) when (Unavailable(error)) { }
            pending.Add(new("change", id));
            if (fast) Interlocked.Exchange(ref urgent, 1);
            Interlocked.CompareExchange(ref firstChange, Environment.TickCount64, 0);
        }

        private static string? TextValue(AutomationElement element)
        {
            if (element.GetCachedPropertyValue(AutomationElement.IsPasswordProperty, true) is true) return null;
            if (element.GetCachedPropertyValue(ValuePattern.ValueProperty, true) is string value) return value;
            if (element.GetCachedPropertyValue(RangeValuePattern.ValueProperty, true) is double number)
                return number.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (element.GetCachedPropertyValue(AutomationElement.IsTextPatternAvailableProperty, true) is true
                && element.TryGetCurrentPattern(TextPattern.Pattern, out var raw))
                return ((TextPattern)raw).DocumentRange.GetText(160);
            return null;
        }

        private Row Describe(AutomationElement element, string id = "", string parent = "")
        {
            if (Scope.Property.Length != 0)
            {
                object Field(AutomationProperty key) => element.GetCachedPropertyValue(key, true);
                if (Scope.Property is "value" or "name" && Field(AutomationElement.IsPasswordProperty) is true)
                    throw Reject("PROPERTY_UNAVAILABLE");
                object? fieldValue = Scope.Property switch
                {
                    "name" => Field(AutomationElement.NameProperty) as string,
                    "value" => TextValue(element),
                    "enabled" => Field(AutomationElement.IsEnabledProperty) as bool?,
                    "focused" => Field(AutomationElement.HasKeyboardFocusProperty) as bool?,
                    "selected" => Field(SelectionItemPattern.IsSelectedProperty) as bool?,
                    "toggle" => Field(TogglePattern.ToggleStateProperty) is ToggleState state ? state.ToString() : null,
                    "expansion" => Field(ExpandCollapsePattern.ExpandCollapseStateProperty) is ExpandCollapseState e ? e.ToString() : null,
                    _ => null
                };
                if (fieldValue == null) throw Reject("PROPERTY_UNAVAILABLE");
                var text = fieldValue is bool flag ? flag ? "true" : "false" : fieldValue.ToString()!;
                return new("Property", "", false, false, text.Length <= 160 ? text : text.Substring(0, 160), false, "", "");
            }
            object Get(AutomationProperty key) => element.GetCachedPropertyValue(key, true);
            string Short(string text) => text.Length <= 160 ? text : text.Substring(0, 160);
            var password = Get(AutomationElement.IsPasswordProperty) is true;
            var value = TextValue(element);
            var readable = new List<string> { "enabled", "focused" };
            if (!password && Get(AutomationElement.NameProperty) is string) readable.Add("name");
            if (!password && value != null) readable.Add("value");
            if (Get(SelectionItemPattern.IsSelectedProperty) is bool) readable.Add("selected");
            if (Get(TogglePattern.ToggleStateProperty) is ToggleState) readable.Add("toggle");
            if (Get(ExpandCollapsePattern.ExpandCollapseStateProperty) is ExpandCollapseState) readable.Add("expansion");
            return new((Get(AutomationElement.ControlTypeProperty) as ControlType)?.ProgrammaticName.Split('.').Last() ?? "Other",
                password ? "" : Short(Get(AutomationElement.NameProperty) as string ?? ""),
                Get(AutomationElement.IsEnabledProperty) is true, Get(AutomationElement.HasKeyboardFocusProperty) is true,
                password ? "" : Short(value ?? ""), Get(SelectionItemPattern.IsSelectedProperty) is true,
                Get(TogglePattern.ToggleStateProperty) is ToggleState toggle ? toggle.ToString() : "",
                Get(ExpandCollapsePattern.ExpandCollapseStateProperty) is ExpandCollapseState expansion ? expansion.ToString() : "",
                id.Replace('/', '.'), parent.Replace('/', '.'),
                password ? "" : Short(Get(AutomationElement.AutomationIdProperty) as string ?? ""),
                string.Join(",", readable));
        }

        private void Walk(AutomationElement element, int depth, CancellationToken token, string parent = "")
        {
            token.ThrowIfCancellationRequested();
            var id = WindowNotifications.Id(element.GetRuntimeId());
            if (id == null || rows.ContainsKey(id)) { incomplete = true; return; }
            rows.Add(id, (element, Describe(element, id, parent)));
            if (Scope.Property.Length != 0) return;
            if (depth >= 24 || rows.Count >= 128) { incomplete = true; return; }
            var walker = TreeWalker.ControlViewWalker;
            try
            {
                for (var child = walker.GetFirstChild(element, cache); child != null; child = walker.GetNextSibling(child, cache))
                {
                    var count = rows.Count;
                    Walk(child, depth + 1, token, id);
                    if (rows.Count == count || rows.Count >= 128) return;
                }
            }
            catch (ElementNotAvailableException)
            {
                // 虚拟列表行换代时仅标记本次遍历不完整，根控件由读取前后独立核验。
                incomplete = true;
            }
        }

        internal static bool Due(long now, long at, bool urgent) =>
            at != 0 && (now - at >= 100 || urgent);

        internal static int Interval(bool subscribed, int reliable, int fallback) =>
            subscribed ? reliable >= 3 ? 15000 : 5000 : fallback * 1000;

        internal void Seed(Snapshot snapshot, long captured)
        {
            if (snapshot.Elements.Count is < 1 or > 128) return;
            try
            {
                foreach (var (key, reference) in snapshot.Elements)
                {
                    if (reference.Window.Handle != target.Id) continue;
                    var parent = TreeWalker.ControlViewWalker.GetParent(reference.Element);
                    var parentId = parent == null ? "" : WindowNotifications.Id(parent.GetRuntimeId()) ?? "";
                    rows.Add(key, (reference.Element, Describe(reference.Element.GetUpdatedCache(cache), key, parentId)));
                }
            }
            catch (Exception error) when (Unavailable(error))
            {
                rows.Clear();
                return;
            }
            capturedAt = captured;
            checkedAt = captured;
            stamp = Guid.NewGuid().ToString("N");
            // 订阅前可能已变化，首轮心跳即校准，之后进入常规间隔。
            calibrate = Environment.TickCount64 + 900;
        }

        internal object Read(CancellationToken token, string acknowledged)
        {
            var now = Environment.TickCount64;
            Expires = now + 30000;
            var at = Interlocked.Read(ref firstChange);
            var full = now >= calibrate;
            var reused = !full && acknowledged.Length == 0;
            var dirty = Due(now, at, Volatile.Read(ref urgent) != 0);
            bool changed = false;
            if (dirty || full)
            {
                Interlocked.Exchange(ref firstChange, 0);
                Interlocked.Exchange(ref urgent, 0);
                CheckRoot();
                var notices = pending.Take().Notices;
                if (dirty)
                {
                    drainedSignals = Interlocked.Read(ref signals);
                    drainedSignalAt = Interlocked.Read(ref lastSignalAt);
                    signalUnknown = notices == null || notices.Any(notice => notice.Id == null);
                    signalIds = notices?.Where(notice => notice.Id != null)
                        .Select(notice => notice.Id!.Replace('/', '.')).Distinct().ToArray() ?? [];
                }
                var previous = rows.Values.Select(pair => pair.Data).ToArray();
                var partial = incomplete;
                if (notices == null) full = true;
                else if (!full)
                {
                    foreach (var notice in notices)
                    {
                        token.ThrowIfCancellationRequested();
                        if (notice.Id == null || !rows.TryGetValue(notice.Id, out var pair)) { full = true; break; }
                        try { rows[notice.Id] = (pair.Element, Describe(pair.Element.GetUpdatedCache(cache), notice.Id, pair.Data.ParentId)); }
                        catch (Exception error) when (Unavailable(error)) { full = true; break; }
                    }
                }
                if (full)
                {
                    rows.Clear();
                    incomplete = false;
                    Walk(root.GetUpdatedCache(cache), 1, token);
                }
                CheckRoot();
                checkedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                changed = partial != incomplete || !previous.SequenceEqual(rows.Values.Select(pair => pair.Data));
                if (notices == null || changed && !dirty) reliable = 0;
                else if (dirty && changed) reliable = Math.Min(3, reliable + 1);
                if (full)
                {
                    fallback = changed ? 1 : Math.Min(5, fallback + 1);
                    calibrate = now + Interval(subscribed, reliable, fallback);
                }
            }
            if (changed)
            {
                stamp = Guid.NewGuid().ToString("N");
                capturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            }
            changed = acknowledged != stamp;
            return new { stamp, capturedAt, reused = reused && !dirty, property = Scope.Property, snapshot = new { windowId = (long)target.Id, processId = target.Pid, className = target.Class },
                cua = new { subscribed, reliable = reliable >= 3, incomplete, interval = subscribed ? 1 : fallback,
                    version = 2, signals = drainedSignals, signalIds, signalUnknown, checkedAt, signalAt = drainedSignalAt },
                changed, elements = changed ? rows.Values.Select(pair => pair.Data).ToArray() : [] };
        }

        internal object Query(string id, string property, CancellationToken token)
        {
            CheckRoot();
            if (!Matches(WindowIdentity.Read(target.Id))) throw Reject("WINDOW_CHANGED");
            AutomationElement element = root;
            string key = Scope.Element;
            if (id.Length != 0)
            {
                key = id.Replace('.', '/');
                if (rows.TryGetValue(key, out var selected)) element = selected.Element;
                else if (detailReferences.TryGetValue(key, out var detail)) element = detail;
                else throw Reject("CONTROL_CHANGED");
                RequireMember(element, target.Id, key);
                var candidate = element;
                while (candidate != null && !Automation.Compare(candidate, root))
                    candidate = TreeWalker.ControlViewWalker.GetParent(candidate);
                if (candidate == null) throw Reject("CONTROL_CHANGED");
            }
            if (Scope.Property.Length != 0 && (property != Scope.Property || key != Scope.Element))
                throw Reject("PROPERTY_UNAVAILABLE");
            if (property is not ("" or "name" or "value" or "enabled" or "focused" or "selected" or "toggle" or "expansion"))
                throw Reject("INVALID_ARGUMENT");
            if (key.Length == 0 && property.Length != 0)
                key = WindowNotifications.Id(element.GetRuntimeId()) ?? throw Reject("CONTROL_CHANGED");
            using var view = new StructureWatch(target, new(key, property), element, subscribe:false);
            var result = view.Read(token, "");
            if (!Matches(WindowIdentity.Read(target.Id))) throw Reject("WINDOW_CHANGED");
            if (property.Length == 0)
            {
                foreach (var (runtimeId, reference) in view.rows)
                {
                    if (detailReferences.Count >= 512 && !detailReferences.ContainsKey(runtimeId))
                        detailReferences.Remove(detailReferences.First().Key);
                    detailReferences[runtimeId] = reference.Element;
                }
            }
            return result;
        }

        public void Dispose()
        {
            while (cleanup.TryPop(out var remove))
                try { remove(); } catch (Exception error) when (Unavailable(error)) { }
            rows.Clear();
            detailReferences.Clear();
        }
    }
}
