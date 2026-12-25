// 官方光标绘制独占后台队列。输入线程不等待启动、写管道或动画回执。
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace DeepSeek.Cua.Windows;

internal static class ProgramAnimator
{
    private static readonly Dictionary<string,string> Files = new(StringComparer.OrdinalIgnoreCase) { /*files*/ };
    private static readonly BlockingCollection<(Guid Owner,string Method,PointerTarget? Target,nint Window)> Queue = new(128);
    private static int started;
    private static int next;
    private static Process? child;

    internal static void Point(Guid owner,PointerTarget target) => Send(owner,"point",target,target.WindowId);
    internal static void Settle(Guid owner,nint window) => Send(owner,"settle",null,window);
    internal static void Clear(Guid owner) => Send(owner,"clear",null,0);

    private static void Send(Guid owner,string method,PointerTarget? target,nint window)
    {
        try {
            if(Volatile.Read(ref started)==0 && method!="point")return;
            if(Interlocked.CompareExchange(ref started,1,0)==0)
                new Thread(Run){IsBackground=true,Name="代理光标"}.Start();
            Queue.TryAdd((owner,method,target,window));
        } catch(Exception error){Trace.TraceWarning("光标队列不可用 "+error.GetType().Name);}
    }

    private static Process Start()
    {
        var dir=Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"..","..","dsh-cua-animator","win-x64"));
        for(var node=new DirectoryInfo(dir);node!=null;node=node.Parent)
            if((node.Attributes&FileAttributes.ReparsePoint)!=0)throw new IOException();
        using var sha=SHA256.Create();
        var names=Directory.GetFiles(dir);
        if(names.Length!=Files.Count)throw new IOException();
        foreach(var path in names){
            if((File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0)throw new IOException();
            using var file=File.OpenRead(path);
            var hash=BitConverter.ToString(sha.ComputeHash(file)).Replace("-","").ToLowerInvariant();
            if(!Files.TryGetValue(Path.GetFileName(path),out var expected)||expected!=hash)throw new IOException();
        }
        var process=Process.Start(new ProcessStartInfo(Path.Combine(dir,"dsh-cua-animator.exe")){
            WorkingDirectory=dir,UseShellExecute=false,CreateNoWindow=true,
            RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true
        })??throw new IOException();
        process.BeginErrorReadLine();
        return process;
    }

    private static void Run()
    {
        foreach(var item in Queue.GetConsumingEnumerable()){
            try {
                if(item.Method!="point" && child==null)continue;
                if(child==null||child.HasExited){child?.Dispose();child=Start();}
                var owner=item.Owner.ToString("N");
                var window=item.Window.ToString();
                var id=++next;
                object message;
                if(item.Target is { } point){
                    var frame=JsonSerializer.SerializeToElement(OperationPrepare.Frame("",point,false));
                    message=new {id,method="point",owner,window,pointer=frame.GetProperty("pointer"),timeoutMs=300};
                }else if(item.Method=="settle")message=new {id,method="settle",owner,window};
                else message=new {id,method="clear",owner};
                var bytes=Encoding.UTF8.GetBytes(JsonSerializer.Serialize(message)+"\n");
                var stream=child.StandardInput.BaseStream;
                if(!stream.WriteAsync(bytes,0,bytes.Length).Wait(1000))throw new TimeoutException();
                var reply=child.StandardOutput.ReadLineAsync();
                if(!reply.Wait(1500)||reply.Result==null)throw new IOException();
                using var answer=JsonDocument.Parse(reply.Result);
                if(answer.RootElement.GetProperty("id").GetInt32()!=id||answer.RootElement.TryGetProperty("error",out _))
                    throw new IOException();
            }catch(Exception error){
                Trace.TraceWarning("光标显示不可用 "+error.GetType().Name);
                try{child?.Kill();}catch(Exception){}
                child?.Dispose();child=null;
            }
        }
    }
}
