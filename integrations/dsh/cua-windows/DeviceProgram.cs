// 电脑程序专用通道。执行复用官方完整方法，业务授权仍由项目逐次校验。
using System.Globalization;
using System.Text.Json;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    private static readonly HashSet<string> ProgramMethods = new(StringComparer.Ordinal) {
        "getCapabilities", "listApps", "findApps", "getApp", "launchApp", "activate", "show", "listWindows", "getState",
        "listActions", "getActionSchema", "performAction", "invoke", "mouseMove", "toggleMouse", "click", "setValue",
        "selectText", "typeText", "paste", "pressKey", "sendKeyEvent", "scroll", "drag", "screenshot",
        "getHeldInputs", "releaseHeldInputs", "takeWindowActivity", "inspectWindow"
    };
    private nint programParent; // 批次派生窗口的所属父窗，仅在本次调用生效。
    // 动作线程独占增删和执行器；旁路只按归属读取已发布的观察票。
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, (DeviceBridge Bridge, ClientState State)> programs = new(StringComparer.Ordinal);
    private readonly RetiredPrograms retiredPrograms = new();
    private volatile bool releaseStarted;

    // 只合并确实退役的连续序号，乱序到达的空档仍有效。旧随机编号保留精确匹配。
    private sealed class RetiredPrograms : IDisposable
    {
        private Dictionary<string, List<(long First, long Last)>> streams = new(StringComparer.Ordinal);
        private HashSet<string> legacy = new(StringComparer.Ordinal);
        private const int Capacity = 4096;
        private int count;
        private readonly RetirementArchive archive = new();
        private DateTime retryAfter;
        public void Dispose() => archive.Dispose();

        private static bool Sequence(string owner, out string stream, out long number)
        {
            stream = "";
            number = 0;
            int start = owner.Length - 36;
            if (start <= 0 || owner[start - 1] != ':' || owner[start + 14] != '8') return false;
            var suffix = owner.Substring(start);
            if (!Guid.TryParseExact(suffix, "D", out var id) || id.ToString("D") != suffix) return false;
            stream = suffix.Substring(0, 28);
            number = long.Parse(suffix.Substring(28), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            return true;
        }

        // 查找第一个末端不小于目标序号的区间。
        private static int Locate(List<(long First, long Last)> ranges, long number)
        {
            int low = 0, high = ranges.Count;
            while (low < high) {
                int mid = low + (high - low) / 2;
                if (ranges[mid].Last < number) low = mid + 1;
                else high = mid;
            }
            return low;
        }

        internal bool Contains(string owner)
        {
            if (!Sequence(owner, out var stream, out var number))
                return legacy.Contains(owner) || archive.Contains(owner, -1);
            if (streams.TryGetValue(stream, out var ranges)) {
                int i = Locate(ranges, number);
                if (i < ranges.Count && ranges[i].First <= number) return true;
            }
            return archive.Contains(stream, number);
        }

        internal void Add(string owner, bool wasActive = false)
        {
            // 活动实例创建时已核验过身份。迟到的重复注销在文件不可读时仍可记入内存。
            if (!wasActive) {
                try { if (Contains(owner)) return; }
                catch (Exception error) when (error is System.IO.IOException or UnauthorizedAccessException or System.Security.SecurityException) {
                    retryAfter = DateTime.UtcNow.AddMinutes(1);
                }
            }
            if (!Sequence(owner, out var stream, out var number)) { if (legacy.Add(owner)) count++; }
            else Insert(stream, number);
            if (count <= Capacity || DateTime.UtcNow < retryAfter) return;
            try {
                archive.Append(streams.SelectMany(pair => pair.Value.Select(range =>
                    (pair.Key, range.First, range.Last))).Concat(legacy.Select(key => (key, -1L, -1L))));
                streams = new(StringComparer.Ordinal);
                legacy = new(StringComparer.Ordinal);
                count = 0;
            } catch (Exception error) when (error is System.IO.IOException or UnauthorizedAccessException or System.Security.SecurityException) {
                // 存储不可用时优先保留完整记录和注销能力，不对每次调用重试写盘。
                retryAfter = DateTime.UtcNow.AddMinutes(1);
            }
        }

        private void Insert(string stream, long number)
        {
            if (!streams.TryGetValue(stream, out var ranges)) streams.Add(stream, ranges = new());
            int i = Locate(ranges, number);
            if (i < ranges.Count && ranges[i].First <= number) return;
            bool left = i > 0 && ranges[i - 1].Last + 1 == number;
            bool right = i < ranges.Count && ranges[i].First == number + 1;
            if (left) {
                ranges[i - 1] = (ranges[i - 1].First, right ? ranges[i].Last : number);
                if (right) {
                    ranges.RemoveAt(i);
                    count--;
                    if (ranges.Capacity > 4 * ranges.Count) ranges.TrimExcess();
                }
            } else if (right) ranges[i] = (number, ranges[i].Last);
            else { ranges.Insert(i, (number, number)); count++; }
        }

        internal static bool Check()
        {
            var history = new RetiredPrograms();
            const string prefix = "root:a:12345678-1234-8abc-9abc-0000";
            for (int i = 0; i < 4096; i++) if (i != 100) history.Add(prefix + i.ToString("x8"));
            if (history.Contains(prefix + "00000064") || !history.Contains(prefix + "00000065")) return false;
            history.Add(prefix + "00000064");
            history.Add(prefix + "00000064");
            history.Add("legacy");
            return history.count == 2 && history.streams.Count == 1 && history.streams.Values.Single().Count == 1 &&
                history.legacy.Count == 1 && history.Contains("legacy") &&
                history.Contains(prefix + "00000000") && history.Contains(prefix + "00000fff") &&
                !history.Contains(prefix + "00001000") && !history.Contains(prefix + "ffffffff");
        }
    }

    // 字符消息的实际投递结果优先于执行前标记。整批派发状态还包括此前成功的步骤。
    internal static (bool dispatched, bool unknown) FailureOutcome(Exception error, bool dispatched) => error switch {
        NativeFailure { Code: "TEXT_NOT_POSTED" } => (false, false),
        NativeFailure { Code: "TEXT_PARTIAL" } => (true, false),
        ProgramBatchFailure batch => (dispatched, batch.Unknown),
        ProgramStepFailure step => (dispatched, step.Unknown),
        _ => (dispatched, dispatched)
    };

    private static bool ExplicitlyNotDispatched(JsonElement value) => value.ValueKind==JsonValueKind.Object &&
        value.TryGetProperty("dispatched",out var delivered) && delivered.ValueKind==JsonValueKind.False;

    private static bool CheckProgramContract() {
        // 官方列表是数组，动作回执才可能含 dispatched（是否派发）；普通值不能按对象读取。
        return FailureOutcome(new NativeFailure("TEXT_NOT_POSTED","全部字符失败"),true)==(false,false) &&
            FailureOutcome(new NativeFailure("TEXT_PARTIAL","中途失败"),true)==(true,false) &&
            FailureOutcome(new ProgramBatchFailure(false,new {}),true)==(true,false) &&
            FailureOutcome(new TimeoutException(),true)==(true,true) &&
            CheckRecordSelection() && RetiredPrograms.Check() && HeldInputs.CheckProgramRelease() && !ExplicitlyNotDispatched(Json(new[]{new {id="fixture",name="示例应用"}})) &&
            !ExplicitlyNotDispatched(Json(Array.Empty<object>())) && !ExplicitlyNotDispatched(JsonDocument.Parse("null").RootElement) &&
            !ExplicitlyNotDispatched(Json(new {dispatched=true})) && ExplicitlyNotDispatched(Json(new {dispatched=false})) &&
            ReplacementUnknown(Json(new {textMatches=(bool?)null,restored=false})) &&
            !ReplacementUnknown(Json(new {textMatches=false,restored=false})) &&
            !ReplacementUnknown(Json(new {textMatches=true,restored=false})) &&
            !ReplacementUnknown(Json(new {textMatches=false,restored=true}));
    }

    private async Task<object> ProgramDispatch(JsonElement args, CancellationToken token)
    {
        var owner = Text(args,"owner");
        if (owner.Length is < 1 or > 256) throw Reject("INVALID_ARGUMENT");
        if (Text(args,"generation") is {Length: >0} expected && expected != generation) throw Reject("STALE_GENERATION");
        if (Text(args,"method") == "releaseProgramInputs") {
            // 评估结束释放持有输入，常驻程序和原生窗口对象继续有效。
            if (programs.TryGetValue(owner,out var active)) {
                ProgramAnimator.Clear(active.State.Connection);
                active.Bridge.ClearReadiness();
                await executor.ReleaseProgramInputs(active.State,token);
            }
            return new {generation,value=new {released=true}};
        }
        if (Text(args,"method") == "releaseProgram") {
            var wasActive = programs.TryGetValue(owner,out var prior);
            if (wasActive) {
                ProgramAnimator.Clear(prior.State.Connection);
                prior.Bridge.releaseStarted = true;
                prior.Bridge.ClearReadiness();
                await executor.ReleaseProgramInputs(prior.State,token);
                await executor.ReleaseConnection(prior.State,config.GraceMs);
                prior.State.Clear(); programs.TryRemove(owner,out _);
            }
            retiredPrograms.Add(owner, wasActive);
            return new {generation,value=new {released=true}};
        }
        if(Text(args,"method")=="programReady")throw Reject("INVALID_ARGUMENT");
        if (!programs.TryGetValue(owner,out var program)) {
            if (retiredPrograms.Contains(owner)) throw Reject("STALE_PROGRAM");
            var connection = new ClientState(); executor.Connect(connection,config);
            program = (new DeviceBridge(executor,connection,config,generation),connection);
            programs[owner]=program;
        }
        if (program.Bridge.releaseStarted) throw Reject("STALE_PROGRAM");
        program.Bridge.PreviewTarget = PreviewTarget;
        try { return await program.Bridge.ProgramOperation(args,token); }
        finally { Dispatched = program.Bridge.Dispatched; }
    }

    internal async Task ClosePrograms()
    {
        foreach (var program in programs.Values) {
            program.Bridge.ClearReadiness();
            await executor.ReleaseConnection(program.State,config.GraceMs);
            program.State.Clear();
        }
        programs.Clear();
    }

    private async Task<object> ProgramOperation(JsonElement args, CancellationToken token)
    {
        // 只允许已确认的新输入框跨越紧随其后的同窗快照，原票号始终作废。
        var prior = readiness;
        ClearReadiness();
        Dispatched=false; state.BeforeDelivery=null; state.ActivateWindow=null;
        programParent=long.TryParse(Text(args,"parent_window"),out var parent)?checked((nint)parent):0;
        var method = Text(args, "method");
        if (!ProgramMethods.Contains(method) && !ProgramExtensions.Contains(method)) throw Reject("INVALID_ARGUMENT");
        var parameters = args.GetProperty("params");
        if(method=="batch") {
            object batch;
            try { batch=await ProgramExtension(method,parameters,token); }
            finally {ClearReadiness();}
            if(FindReadiness(parameters,batch) is { } found)return new {generation,value=batch,readinessId=found};
            return new {generation,value=batch};
        }
        var releasing = method == "releaseHeldInputs" ||
            (method is "sendKeyEvent" or "toggleMouse" && Text(parameters, "direction") == "up");
        if (method == "getApp")
        {
            var selector = Text(parameters, "selector");
            var chosen = await Execute("getApp", new { selector }, token);
            var running=Flag(chosen,"running");
            if(!running) {
                state.BeforeLaunch=()=>{token.ThrowIfCancellationRequested();Dispatched=true;};
                try { running=Flag(await Execute("launchApp",new {appHandle=Text(chosen,"appHandle")},token),"running"); }
                finally {state.BeforeLaunch=null;}
            }
            return new { generation, value = new { appHandle = Text(chosen,"appHandle"), name = Text(chosen,"name"), running } };
        }
        var handle = Text(parameters, "appHandle");
        var windowId = Text(parameters, "windowId");
        nint previousFocus=0;
        if(method=="inspectWindow")return InspectProgramWindow(parameters,token);
        // 由官方持有输入表按原目标释放。释放不依赖新的焦点或观察快照。
        if (releasing && method != "releaseHeldInputs") {
            state.App(handle);
            var keyboard = method == "sendKeyEvent";
            var name = keyboard ? Input.HoldKeyName(Text(parameters,"key")) : Text(parameters,"mouseButton");
            var id = checked((nint)long.Parse(windowId, CultureInfo.InvariantCulture));
            Dispatched = await executor.ReleaseProgramControl(state, handle, id, name, keyboard,
                Flag(parameters, "useSystemInput"), token);
            return new {generation, value = new {dispatched = Dispatched}};
        }
        var read = method is "getCapabilities" or "listApps" or "findApps" or "getState" or "listWindows" or
            "getActionSchema" or "listActions" or "screenshot" or "getHeldInputs" or "takeWindowActivity" or "readText" or "readTable" or "waitWindow" or "findControl" or "waitControl";
        if(!read && !releasing && windowId.Length==0 && method != "launchApp")
            state.BeforeDelivery=()=>{token.ThrowIfCancellationRequested();Dispatched=true;};
        if (windowId.Length > 0 && !releasing)
        {
            var id = checked((nint)long.Parse(windowId, CultureInfo.InvariantCulture));
            void Preview()
            {
                var kind = new System.Text.StringBuilder(256);
                if (Win32.GetWindowThreadProcessId(id, out var pid) == 0 || GetClass(id, kind, kind.Capacity) == 0 ||
                    programParent != 0 && RelatedWindow(id,4) != programParent) throw Reject("WINDOW_CHANGED");
                PreviewTarget?.Invoke(new { window_id = (long)id, process_id = pid, class_name = kind.ToString() });
            }
            // 官方执行器校验窗口归属及坐标。业务扩展另经官方窗口对象访问目标。
            state.BeforeDelivery = () => {
                token.ThrowIfCancellationRequested();
                if (ProgramExtensions.Contains(method))
                    DesktopSession.RequireInteractive();
                Preview();
                if(method=="pressKey"&&RefreshKey(parameters))previousFocus=FocusedHandle(id);
                if (!read) Dispatched = true;
            };
            if (method == "activate") state.ActivateWindow = id;
        }
        if (method == "launchApp") state.BeforeLaunch = () => { token.ThrowIfCancellationRequested(); Dispatched = true; };
        try {
            var value = ProgramExtensions.Contains(method) ? Json(await ProgramExtension(method,parameters,token)) : Json(await Execute(method, parameters, token));
            if(ExplicitlyNotDispatched(value))Dispatched=false;
            if(programParent==0 && method=="getState" && SnapshotReadiness(prior,parameters,value) is { } observed)
                return new {generation,value,readinessId=observed};
            if(programParent==0 && Dispatched && RememberReadiness(method,parameters,previousFocus) is { } ticket)
                return new { generation, value, readinessId=ticket };
            return new { generation, value };
        } finally { state.BeforeLaunch = null; }
    }
}
