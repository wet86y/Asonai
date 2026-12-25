// 项目专用原生入口。每个辅助进程独占继承管道、执行器及快照，不建立可由其他实例连接的服务。
using System.Diagnostics;
using System.Globalization;
using System.IO.Pipes;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal static class PrivateEntry
{
    private const int ActionMs = 4_000; // 普通动作预算，从助手收到请求后起算。
    private const int StartupMs = 60_000; // 启动预算与动作分开。
    private static readonly NativeConfig Config =
        new(1024 * 1024, 32 * 1024 * 1024, ActionMs, 0, ActionMs, ActionMs, 60000, 25,
            5000, 64, new(null, null, null));

    internal static bool CheckConfig() => Config.TextEventIntervalMs == 0 && Config.MaxClickHoldMs == 5000 &&
        Config.MaxRequestBytes == 1024 * 1024 && Config.MaxResponseBytes == 32 * 1024 * 1024 &&
        Config.AxTimeoutMs == 4000 && Config.ScreenshotTimeoutMs == 4000 && Config.TimeoutMs == 4000 &&
        StartupMs == 60000 &&
        Config.GraceMs == 60000 && Config.PollIntervalMs == 25 &&
        Config.InputGap is { Show: null, Activate: null, UseSystemInput: null };

    // 业务扩展、清理和独立辅助请求不占用普通动作预算。
    internal static int RequestTimeout(string op, JsonElement args)
    {
        if (op != "desktop.execute") return 60_000;
        if (args.ValueKind != JsonValueKind.Object || !args.TryGetProperty("method", out var name) ||
            name.ValueKind != JsonValueKind.String) return Config.TimeoutMs;
        var method = name.GetString();
        if (method is "releaseProgram" or "releaseProgramInputs" or "releaseHeldInputs")
            return Config.GraceMs;
        if (method is "batch" or "inspectWindow" or "readText" or "readTable" or "manageWindow")
            return 30_000;
        if (method != "click" || !args.TryGetProperty("params", out var fields) ||
            fields.ValueKind != JsonValueKind.Object ||
            !fields.TryGetProperty("holdMs", out var hold) || hold.ValueKind != JsonValueKind.Number ||
            !hold.TryGetInt32(out var ms) || ms < 1 || ms > Config.MaxClickHoldMs)
            return Config.TimeoutMs;
        // 双击的每次按住均独立计时。参数合法性仍由官方执行器判断。
        var twice = fields.TryGetProperty("clickCount", out var count) &&
            count.ValueKind == JsonValueKind.Number && count.TryGetInt32(out var n) && n == 2;
        return Config.TimeoutMs + ms * (twice ? 2 : 1);
    }

    // 输入输出均沿用已有设备协议，拒绝超长、不完整及重复字段的请求。
    internal static JsonElement? Read(Stream input)
    {
        var first = input.ReadByte();
        if (first < 0) return null;
        int Next() => input.ReadByte() is >= 0 and var value ? value : throw new EndOfStreamException();
        int size = (first << 24) | (Next() << 16) | (Next() << 8) | Next();
        if (size <= 0 || size > Config.MaxRequestBytes) throw new InvalidDataException();
        var bytes = new byte[size];
        for (var offset = 0; offset < size;)
        {
            var count = input.Read(bytes, offset, size - offset);
            if (count == 0) throw new EndOfStreamException();
            offset += count;
        }
        return WireJson.Parse(WireJson.Utf8.GetString(bytes));
    }

    private static void Write(Stream output, object response)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(response, WireJson.Options);
        if (bytes.Length > Config.MaxResponseBytes) throw new InvalidDataException();
        var size = bytes.Length;
        output.WriteByte((byte)(size >> 24));
        output.WriteByte((byte)(size >> 16));
        output.WriteByte((byte)(size >> 8));
        output.WriteByte((byte)size);
        output.Write(bytes, 0, size);
        output.Flush();
    }

    // 句柄由父进程直接复制到本进程，仅接收一次。旁路不进入动作分派或输出管道。
    private static void StartReadiness(JsonElement handles, DeviceBridge bridge)
    {
        try
        {
            var read = checked((nint)handles[0].GetInt64());
            var write = checked((nint)handles[1].GetInt64());
            new Thread(() =>
            {
                try
                {
                    using var input = new AnonymousPipeClientStream(PipeDirection.In, new SafePipeHandle(read, true));
                    using var output = new AnonymousPipeClientStream(PipeDirection.Out, new SafePipeHandle(write, true));
                    while (Read(input) is { } message)
                    {
                        var id = message.GetProperty("request_id").GetString();
                        if (id == null || id.Length is < 1 or > 128 || message.GetProperty("protocol_version").GetInt32()!=1 ||
                            message.GetProperty("op").GetString()!="desktop.execute") return;
                        var result = bridge.ProbeProgram(message.GetProperty("args"));
                        Write(output, new { protocol_version = 1, request_id = id, ok = true, result });
                    }
                }
                catch (Exception) { /* 旁路断开或帧损坏不终止原生动作。 */ }
            }) { IsBackground = true, Name = "voxlock-readiness" }.Start();
        }
        catch (Exception) { /* 探测不可用时保留原计时。 */ }
    }

    // 同步系统调用可能不响应取消。到期先交付一次未知回执，仍等原调用清理后再复用助手。
    internal static async Task ReportTimeout(Task operation, CancellationToken token, Action report)
    {
        var expired = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var registration = token.Register(() => expired.TrySetResult(true));
        if (await Task.WhenAny(operation, expired.Task) == operation || operation.IsCompleted) return;
        report();
    }

    // 同步请求方收到回执后才可发送下一帧。管道提前关闭或越序发送时立即取消在途操作。
    internal static async Task<object> RunExclusive(Task<JsonElement?> next, CancellationTokenSource limit,
        Func<CancellationToken, Task<object>> dispatch)
    {
        if (next.IsCompleted) throw new EndOfStreamException();
        var operation = dispatch(limit.Token);
        if (await Task.WhenAny(operation, next) == next)
        {
            limit.Cancel();
            try { await operation; } catch (OperationCanceledException) { }
            throw new EndOfStreamException();
        }
        return await operation;
    }

    // 隔离测试只验证数据协议及组件绑定，绝不打开交互式桌面。
    public static async Task<int> Main(string[] args)
    {
        try
        {
            if (args is ["--check"]) return DeviceBridge.CheckProtocol();
            if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 19041) ||
                args is not ["--private", var digest, var session, var nonce] ||
                !Guid.TryParseExact(nonce, "N", out _) || !Console.IsInputRedirected || !Console.IsOutputRedirected ||
                session != Applications.SessionId.ToString(CultureInfo.InvariantCulture) || Applications.SessionId <= 0 ||
                Environment.ProcessPath is not { } exe || Applications.Digest(exe) != digest) return 2;
            // 运行身份由启动它的设备执行器和调用前的业务审批约束；这里不再把管理员身份当作组件损坏。
            using var input = Console.OpenStandardInput();
            using var output = Console.OpenStandardOutput();
            using var startup = new CancellationTokenSource(StartupMs);
            await using var mta = new MtaDispatcher();
            await using var sta = new StaDispatcher();
            await sta.Invoke(() => { }, startup.Token);
            await mta.Invoke(() => true, startup.Token);
            await using var monitor = new StaDispatcher("voxlock-cua-input");
            var activity = new WindowActivity(DesktopActivity.GetTickCount64);
            var desktop = await monitor.Invoke(_ => new DesktopActivity(activity), startup.Token);
            await using var executor = new DesktopExecutor(mta, sta, desktop, monitor, activity);
            var state = new ClientState();
            executor.Connect(state, Config);
            var bridge = new DeviceBridge(executor, state, Config, nonce);
            try
            {
                var pending = Task.Run(() => Read(input));
                var attached = false;
                while (await pending is { } message)
                {
                    if (!attached && message.TryGetProperty("readiness_pipe",out var handles)) {
                        attached = true;
                        StartReadiness(handles,bridge);
                    }
                    var id = message.GetProperty("request_id").GetString();
                    if (message.GetProperty("protocol_version").GetInt32() != 1 ||
                        id == null || id.Length is < 1 or > 128) return 4;
                    var op = message.GetProperty("op").GetString()!;
                    var arguments = message.GetProperty("args");
                    int budget = RequestTimeout(op, arguments);
                    using var limit = new CancellationTokenSource(budget);
                    pending = Task.Run(() => Read(input));
                    bool reported = false;
                    bridge.PreviewTarget = target => {
                        lock (output)
                            if (!reported) Write(output, new { protocol_version = 1, request_id = id, preview_target = target });
                    };
                    object response;
                    try
                    {
                        bool action = budget <= ActionMs + 2 * Config.MaxClickHoldMs;
                        var operation = RunExclusive(pending, limit, token => action
                            ? Task.Run(() => bridge.Dispatch(op, arguments, token), token)
                            : bridge.Dispatch(op, arguments, token));
                        if (action)
                        {
                            await ReportTimeout(operation, limit.Token, () => {
                                lock (output)
                                {
                                    if (pending.IsCompleted) return;
                                    reported = true;
                                    Write(output, new { protocol_version = 1, request_id = id, ok = false, outcome_unknown = true,
                                        error = new { generation = nonce, code = "DESKTOP_OUTCOME_UNKNOWN",
                                            native_code = "ACTION_TIMEOUT", outcome_unknown = true,
                                            message = "原生动作超时，结果未知。请核对原任务，禁止自动重放。" } });
                                }
                            });
                        }
                        var result = await operation;
                        response = new { protocol_version = 1, request_id = id, ok = true, result };
                    }
                    catch (EndOfStreamException) { return 5; }
                    catch (Exception error)
                    {
                        // 仅回传固定的错误分类，不记录标题、应用、键入内容或剪贴板。
                        var evidence=error is ProgramBatchFailure batchEvidence?JsonSerializer.SerializeToElement(batchEvidence.Evidence,WireJson.Options):default;
                        var code=error is OperationCanceledException && limit.IsCancellationRequested ? "ACTION_TIMEOUT" :
                            error is NativeFailure failure?failure.Code:error is ProgramStepFailure?"TEXT_UNCONFIRMED":error is ProgramBatchFailure&&evidence.TryGetProperty("completed_steps",out var steps)&&steps.GetArrayLength()>0?steps[steps.GetArrayLength()-1].GetProperty("code").GetString()!:"NATIVE_FAILURE";
                        var (dispatched, unknown) = DeviceBridge.FailureOutcome(error, bridge.Dispatched);
                        var messageText=unknown?"当前步骤结果未知；此前确认步骤见证据，禁止自动重放。":code switch {
                            "TEXT_NOT_POSTED" => "当前输入步骤的所有字符均未投递。",
                            "TEXT_PARTIAL" => "当前输入步骤仅投递了部分文字，请读回核对，避免重复输入。",
                            _ when dispatched => "操作已派发但未达到预期；已完成步骤见证据，后续已停止，禁止整批重放。",
                            "ACTION_TIMEOUT" => "操作超时，当前步骤未派发。",
                            "UNSUPPORTED" => "目标不支持该动作，请核对控件实际公布的动作名称。",
                            "WINDOW_CHANGED" => "目标窗口已变化，请重新观察。",
                            "STALE_APP" => "应用引用已失效，请重新选择应用。",
                            _ => "操作未派发，原生错误代码为 " + code
                        };
                        object detail = messageText + " (" + code + ")";
                        if (op == "desktop.execute")
                            detail = new { generation = nonce, code = unknown ? "DESKTOP_OUTCOME_UNKNOWN" : error is ProgramBatchFailure ? "DESKTOP_BATCH_PARTIAL" : code,
                                native_code = code, message = messageText, outcome_unknown = unknown, dispatched,
                                evidence=error is ProgramBatchFailure batch ? batch.Evidence : error is ProgramStepFailure stepFailure?stepFailure.Evidence:null };
                        response = new { protocol_version = 1, request_id = id, ok = false,
                            error = detail, outcome_unknown = unknown };
                    }
                    if (!reported) Write(output, response);
                }
            }
            finally
            {
                try { await bridge.CloseWatches(); await bridge.ClosePrograms(); }
                finally {
                    bridge.CloseRetirementArchive();
                    await executor.ReleaseConnection(state, Config.GraceMs);
                }
                state.Clear();
            }
            return 0;
        }
        catch (Exception) { return 1; }
    }
}
