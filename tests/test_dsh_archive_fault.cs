global using System;
global using System.IO;
global using System.Linq;
global using System.Collections.Generic;
global using System.Threading;
global using System.Threading.Tasks;
using System.Globalization;
using System.Text.Json;
using System.Reflection;

// 仅为故障注入提供执行器替身，不连接桌面或发送输入。
namespace DeepSeek.Cua.Windows;
class ClientState { public Guid Connection { get; }=Guid.NewGuid(); public void Clear(){} }
static class ProgramAnimator {
    public static List<Guid> Cleared=new();
    public static void Clear(Guid owner)=>Cleared.Add(owner);
}
class NativeConfig {public int GraceMs=10;}
class DesktopExecutor {
    public bool fail;
    public int released;
    public void Connect(ClientState s,NativeConfig c){}
    public Task ReleaseProgramInputs(ClientState s,CancellationToken t) {
        if(fail)throw new IOException("release failed");
        released++;return Task.CompletedTask;
    }
    public Task ReleaseConnection(ClientState s,int i)=>Task.CompletedTask;
}
internal sealed partial class DeviceBridge(DesktopExecutor executor,ClientState state,NativeConfig config,string generation) {
    bool Dispatched, PreviewTarget;
    // 注销故障夹具不连接桌面，也不提供就绪信号。
    void ClearReadiness() {}
    static Exception Reject(string s)=>new Exception(s);
    static string Text(JsonElement a,string k)=>a.TryGetProperty(k,out var v)?v.GetString()!:"";
    Task<object> ProgramOperation(JsonElement a,CancellationToken t)=>Task.FromResult<object>(state);
    public static async Task Main(){
        var e=new DesktopExecutor();
        var b=new DeviceBridge(e,new(),new(),"test");
        Task<object> call(string owner,string method="getCapabilities")=>b.ProgramDispatch(JsonSerializer.SerializeToElement(new {owner,method}),default);
        async Task stale(string o){try {await call(o);throw new Exception("reopened");}catch(Exception x) when(x.Message=="STALE_PROGRAM"){}}
        if(!RetiredPrograms.Check())throw new Exception("ranges");
        for(int i=0;i<10;i++)await call("active"+i);
        // 释放失败后原实例只能重试清理。
        e.fail=true;
        try {await call("active0","releaseProgram");throw new Exception("unexpected");}catch(IOException){}
        await stale("active0");
        e.fail=false;
        await call("active0","releaseProgram");
        if(ProgramAnimator.Cleared.Count!=2 || ProgramAnimator.Cleared.Distinct().Count()!=1)
            throw new Exception("重试时应清理同一程序的光标");
        await stale("active0");
        for(int i=0;i<4096;i++)await call("archived"+i,"releaseProgram");
        static object field(object obj,string name)=>obj.GetType().GetField(name,BindingFlags.NonPublic|BindingFlags.Instance)!.GetValue(obj)!;
        var f=(FileStream)field(field(b.retiredPrograms,"archive"),"file");
        // 模拟已成功归档的文件随后出现短读。
        f.SetLength(0);
        try {await call("archived1");throw new Exception("history missed");}catch(EndOfStreamException){}
        await call("archived1","releaseProgram");
        await stale("archived1");
        for(int i=1;i<10;i++){await call("active"+i);await call("active"+i,"releaseProgram");await stale("active"+i);}
        if(e.released!=10||b.programs.Count!=0)throw new Exception("leak");
        b.CloseRetirementArchive();
        if(File.Exists(f.Name))throw new Exception("archive leaked");

    }
}
