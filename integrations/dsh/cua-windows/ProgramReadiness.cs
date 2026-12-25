// 独立管道只读观察上一条已派发动作，不访问执行器或可变窗口快照。
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Automation;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    private volatile Readiness? readiness;
    private static readonly SemaphoreSlim observationSlots = new(2,2);

    private sealed class Readiness(nint id,uint pid,uint thread,string className,string method,string operation,string digest,
        string element,int first,int second)
    {
        internal readonly string Ticket=Guid.NewGuid().ToString("N");
        internal readonly long Created=Environment.TickCount64;
        internal readonly nint Id=id;
        internal readonly string Method=method, Operation=operation, Digest=digest, Element=element;
        internal readonly int First=first, Second=second;
        internal string? AppHandle, RoleName, ControlName, Confirmed;
        internal volatile string? Kind;
        internal nint PreviousFocus, ReadyFocus;
        internal volatile string? ReadyElement;
        internal string? FirstElement;
        internal volatile bool SawAbsence;
        internal volatile bool Closed;
        internal long ReadyAt;
        // 手动重置事件只用于唤醒同机设备进程。收到通知仍须凭原票和代次复查。
        private EventWaitHandle? notification;
        internal bool Listening => Volatile.Read(ref notification)!=null;
        internal void Listen() {
            try {
                var handle=new EventWaitHandle(false,EventResetMode.ManualReset,
                    @"Local\VoxLock.Readiness."+Ticket,out var created);
                if(!created){handle.Dispose();return;}
                Volatile.Write(ref notification,handle);
                // 主通道可能在创建事件期间撤销了这张票。
                if(Closed)Close();
            } catch(Exception) { /* 不支持事件时继续即时取样。 */ }
        }
        internal void Notify(bool ready) {
            try {
                if(ready)notification?.Set();
                else notification?.Reset();
            } catch(ObjectDisposedException) {}
        }
        internal void Close() {
            // 空串封存尚未确认的票，迟到的确认不得传给下一次快照。
            Interlocked.CompareExchange(ref Confirmed,"",null);
            Closed=true;
            using var handle=Interlocked.Exchange(ref notification,null);
            handle?.Set();
        }
        internal bool Live => !Closed && Environment.TickCount64-Created<5000 &&
            Win32.GetWindowThreadProcessId(Id,out var current)==thread && current==pid && ClassOf(Id)==className;
    }

    private static string ClassOf(nint id)
    {
        var buffer=new System.Text.StringBuilder(256);
        return GetClass(id,buffer,buffer.Capacity)>0?buffer.ToString():"";
    }

    private void ClearReadiness()
    {
        readiness?.Close();
        readiness=null;
    }

    private static bool RefreshKey(JsonElement p)
    {
        var key=Text(p,"key").ToLowerInvariant();
        if(!p.TryGetProperty("modifiers",out var mods))return key=="f5";
        return mods.ValueKind==JsonValueKind.Array && (key=="f5"&&mods.GetArrayLength()==0 ||
            key=="r"&&mods.GetArrayLength()==1&&mods[0].GetString()=="ctrl");
    }

    private static nint FocusedHandle(nint id)
    {
        var thread=Win32.GetWindowThreadProcessId(id,out _);
        var info=new Win32.GuiThreadInfo { Size=(uint)Marshal.SizeOf<Win32.GuiThreadInfo>() };
        return thread!=0&&Win32.GetGUIThreadInfo(thread,ref info)&&info.Focus!=0&&
            Win32.GetAncestor(info.Focus,2)==id&&Win32.GetWindowThreadProcessId(info.Focus,out _)==thread?info.Focus:0;
    }

    private string? FindReadiness(JsonElement p,object batch)
    {
        try {
            var steps=p.GetProperty("steps");
            if(steps.GetArrayLength()!=1||Text(steps[0],"method")!="findControl"||
                Text(steps[0].GetProperty("params"),"role")!="Edit")return null;
            var found=Json(batch).GetProperty("completed_steps")[0].GetProperty("result");
            return Text(found,"elementId").Length>0?RememberReadiness("findControl",found):null;
        } catch(Exception){return null;}
    }

    private string? SnapshotReadiness(Readiness? prior,JsonElement p,JsonElement result)
    {
        try {
            if(prior?.Kind!="freshEdit"||prior.Confirmed is not {Length:>0} key||
                prior.AppHandle!=Text(p,"appHandle")||Environment.TickCount64-prior.Created>=5000||
                prior.Id.ToString(CultureInfo.InvariantCulture)!=Text(p,"windowId")||
                Flag(result,"truncated")||Flag(result,"hasUnreadableElements"))return null;
            var app=state.App(Text(p,"appHandle"));
            if(!app.Snapshots.TryGetValue(prior.Id,out var snapshot)||snapshot.Id!=Text(result,"snapshotId")||
                !snapshot.Elements.ContainsKey(key))return null;
            return RememberReadiness("getState",Json(new {appHandle=Text(p,"appHandle"),
                windowId=Text(p,"windowId"),elementId=key}));
        } catch(Exception){return null;}
    }

    private string? RememberReadiness(string method,JsonElement p,nint previousFocus=0)
    {
        // 不保留正文，亦不读取任何额外窗口。观察准备失败不得改变已经成功的动作。
        try {
            ClearReadiness();
            if(method is not ("launchApp" or "pressKey" or "click" or "invoke" or "performAction" or "typeText" or "paste"
                or "setValue" or "selectText" or "manageWindow" or "show" or "activate" or "scroll" or "drag" or "mouseMove"
                or "getState" or "findControl"))return null;
            var app=state.App(Text(p,"appHandle"));
            WindowState? window;
            if(long.TryParse(Text(p,"windowId"),NumberStyles.None,CultureInfo.InvariantCulture,out var number))
                app.Windows.TryGetValue(checked((nint)number),out window);
            else if(method is "launchApp" or "activate" or "show"){
                // 仅使用本次动作已解析的唯一窗口，不重新枚举或覆盖原快照。
                window=app.Windows.Count==1?app.Windows.Values.Single():null;
            }else return null;
            if(window==null)return null;
            var id=window.Id;
            var op=Text(p,"operation");
            if(method=="pressKey"){
                if(RefreshKey(p))op="refresh";
                else if(p.TryGetProperty("modifiers",out var mods)&&mods.ValueKind==JsonValueKind.Array&&
                    mods.GetArrayLength()==1&&mods[0].GetString()=="ctrl")
                    op=Text(p,"key").ToLowerInvariant() switch {"l"=>"address","a"=>"selectAll",_=>""};
            }
            int Number(string key)=>p.TryGetProperty(key,out var n)?n.GetInt32():0;
            var value=method=="setValue"?Text(p,"value"):method is "typeText" or "paste"?Text(p,"text"):"";
            var thread=Win32.GetWindowThreadProcessId(id,out var pid);
            var className=ClassOf(id);
            if(op!="close"&&(thread==0||className.Length==0||pid!=window.ProcessId))return null;
            readiness=new(id,window.ProcessId,thread,className,method,op,value.Length is >0 and <=10000?ValueDigest(value):"",
                Text(p,"elementId"),Number(op=="move"?"x":"width"),Number(op=="move"?"y":"height"))
                {AppHandle=Text(p,"appHandle"),PreviousFocus=previousFocus};
            return readiness.Ticket;
        } catch(Exception){return null;}
    }

    internal object ProbeProgram(JsonElement args)
    {
        var owner=Text(args,"owner");
        var status="unavailable";
        if(Text(args,"method")=="programReady" && Text(args,"generation")==generation &&
            programs.TryGetValue(owner,out var active) && !active.Bridge.releaseStarted)
            status=active.Bridge.ReadinessStatus(args.GetProperty("params"));
        return new {generation,value=status};
    }

    private string ReadinessStatus(JsonElement p)
    {
        var watch=readiness;
        var kind=Text(p,"kind");
        if(watch==null||watch.Closed||watch.Ticket!=Text(p,"ticket")||
            Environment.TickCount64-watch.Created>5000||watch.Kind!=null&&watch.Kind!=kind)return "unavailable";
        var status=SampleReadiness(watch,kind,p);
        return watch==readiness&&!watch.Closed&&Environment.TickCount64-watch.Created<5000?status:"unavailable";
    }

    private static string SampleReadiness(Readiness watch,string kind,JsonElement p)
    {
        try {
            DesktopSession.RequireInteractive();
            if(!watch.Live){
                if(kind=="window"&&watch.Operation=="close"&&Win32.GetWindowThreadProcessId(watch.Id,out _)==0)return "ready";
                return "unavailable";
            }
            if(kind=="title"){
                var field=p.GetProperty("title");
                var terms=field.ValueKind==JsonValueKind.Array?field.EnumerateArray().Select(v=>v.GetString()).ToArray():new[]{field.GetString()};
                if(terms.Length is <1 or >8 || terms.Any(t=>t is not {Length:>0 and <=128}))return "unavailable";
                var buffer=new System.Text.StringBuilder(Math.Min(Win32.GetWindowTextLength(watch.Id),32767)+1);
                Win32.GetWindowText(watch.Id,buffer,buffer.Capacity);
                var current=buffer.ToString();
                return terms.Any(t=>current.Contains(t!))&&watch.Live?"ready":"pending";
            }
            if(kind is "window" or "read" && watch.Method is "manageWindow" or "show" or "activate" or "launchApp"){
                var target=WindowIdentity.Read(watch.Id);
                bool matched=watch.Method switch {
                    "show"=>WindowState.IsOnScreen(watch.Id),
                    "launchApp"=>WindowState.IsOnScreen(watch.Id)&&target.Width>0&&target.Height>0&&target.Title.Length>0,
                    "activate"=>Win32.GetForegroundWindow()==watch.Id,
                    _=>watch.Operation switch {
                        "move"=>target.X==watch.First&&target.Y==watch.Second,
                        "resize"=>target.Width==watch.First&&target.Height==watch.Second,
                        "maximize"=>IsZoomed(watch.Id),
                        "minimize"=>Win32.IsIconic(watch.Id),
                        "restore"=>WindowState.IsOnScreen(watch.Id)&&!IsZoomed(watch.Id),
                        _=>false
                    }
                };
                return matched&&watch.Live?"ready":"pending";
            }
            if(kind=="control"){
                var selector=p.GetProperty("selector");
                var role=Text(selector,"role");var name=Text(selector,"name");
                if(watch.Operation!="refresh"||role.Length is <1 or >80||name.Length is <1 or >256||
                    watch.Kind!=null&&(watch.RoleName!=role||watch.ControlName!=name))return "unavailable";
                watch.RoleName=role;watch.ControlName=name;
            }else if(kind=="freshEdit"){
                if(watch.Operation!="refresh")return "unavailable";
            }else if(kind=="edit"){
                if(watch.Operation is not ("address" or "selectAll")&&(watch.Element.Length==0||
                    watch.Method is not ("click" or "invoke" or "selectText" or "performAction" or "findControl" or "getState")))
                    return "unavailable";
            }else if(kind is not ("submit" or "read")||watch.Digest.Length==0)return "unavailable";
            if(watch.Kind==null){
                if(!observationSlots.Wait(0))return "unavailable";
                watch.Kind=kind;
                if(p.TryGetProperty("waitMs",out var duration)&&duration.TryGetInt32(out var ms)&&ms is >0 and <=3000)
                    watch.Listen();
                try { _=Task.Run(()=>ObserveControl(watch)); }
                catch { watch.Close();observationSlots.Release();throw; }
            }
            var stamp=Interlocked.Read(ref watch.ReadyAt);
            var focus=watch.ReadyFocus;
            var element=watch.ReadyElement;
            if(stamp!=0&&element!=null&&Environment.TickCount64-stamp<100&&watch.Live&&
                (kind=="control"||(focus!=0?focus==FocusedHandle(watch.Id):Win32.GetForegroundWindow()==watch.Id))&&
                stamp==Interlocked.Read(ref watch.ReadyAt)){
                Interlocked.CompareExchange(ref watch.Confirmed,element,null);
                return "ready";
            }
            return watch.Listening?"listening":"pending";
        }catch(Exception){return "unavailable";}
    }

    // 原页面已存在的控件不能证明刷新生效。首次发现时需要已观察到缺失、替换或原生焦点切换。
    private static bool Fresh(Readiness watch,string key,AutomationElement element)
    {
        watch.FirstElement??=key;
        if(watch.SawAbsence||watch.FirstElement!=key)return true;
        var handle=element.Current.NativeWindowHandle;
        return watch.PreviousFocus!=0&&handle!=0&&watch.PreviousFocus!=handle&&FocusedHandle(watch.Id)==handle;
    }

    private static string? MatchControl(Readiness watch,AutomationElement root,Condition condition)
    {
        var matches=root.FindAll(TreeScope.Descendants,condition);
        if(matches.Count==0)watch.SawAbsence=true;
        if(matches.Count!=1)return null;
        var candidate=matches[0];
        var key=WindowNotifications.Id(candidate.GetRuntimeId());
        if(string.IsNullOrEmpty(key)||!Fresh(watch,key!,candidate))return null;
        RequireMember(candidate,watch.Id,key!);
        return key;
    }

    private delegate void ControlEvent(nint hook,uint change,nint window,int objectId,int child,uint thread,uint time);
    [DllImport("user32.dll")]
    private static extern nint SetWinEventHook(uint first,uint last,nint module,ControlEvent callback,uint process,uint thread,uint flags);
    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(nint hook);

    private static async Task ObserveControl(Readiness watch)
    {
        // 使用独立线程的短期订阅；不触碰原生执行器的控件快照、键鼠或截屏状态。
        try {
            var until=Environment.TickCount64+3000;
            using var signal=new AutoResetEvent(false);
            long revision=0;
            void Changed(){
                Interlocked.Increment(ref revision);
                Interlocked.Exchange(ref watch.ReadyAt,0);
                watch.Notify(false);
                try{signal.Set();}catch(ObjectDisposedException){}
            }
            // 窗口事件只唤醒工作线程。避免在慢应用上等待自动化提供程序完成订阅和退订。
            await using var events=new StaDispatcher("voxlock-ready");
            ControlEvent notify=(_,change,window,_,_,_,_)=>{
                if(!watch.Closed&&change is not (0x800B or 0x800D) &&
                   (window==watch.Id||Win32.IsChild(watch.Id,window)))Changed();
            };
            var named=watch.Kind=="control";
            var root=named?AutomationElement.FromHandle(watch.Id):null;
            var condition=named?new AndCondition(Automation.ControlViewCondition,
                new PropertyCondition(AutomationElement.ControlTypeProperty,Role(watch.RoleName!)),
                new PropertyCondition(AutomationElement.NameProperty,watch.ControlName!)):null;
            nint hook=0;
            try {
                if(!watch.Live)return;
                Win32.GetWindowThreadProcessId(watch.Id,out var pid);
                if(pid==0)return;
                hook=await events.Invoke(_=>SetWinEventHook(0x8000,0x8014,0,notify,pid,0,0),CancellationToken.None);
                while(watch.Live&&Environment.TickCount64<until){
                    var before=Interlocked.Read(ref revision);
                    string? ready=null;
                    try {
                        if(condition!=null)ready=MatchControl(watch,root!,condition);
                        else {
                            // 后台消息只认可目标线程真实持有的子窗口焦点，绝不切换到系统前台取证。
                            var foreground=Win32.GetForegroundWindow()==watch.Id;
                            var focus=foreground?0:FocusedHandle(watch.Id);
                            var current=foreground?AutomationElement.FocusedElement:
                                focus!=0&&focus!=watch.Id?AutomationElement.FromHandle(focus):null;
                            if(current==null){
                                Interlocked.Exchange(ref watch.ReadyAt,0);
                                watch.Notify(false);
                                signal.WaitOne(45);
                                continue;
                            }
                            var key=WindowNotifications.Id(current.GetRuntimeId());
                            if(string.IsNullOrEmpty(key))return;
                            RequireMember(current,watch.Id,key!);
                            if(watch.Kind=="freshEdit"&&current.Current.ControlType!=ControlType.Edit)watch.SawAbsence=true;
                            if((watch.Kind!="freshEdit"||Fresh(watch,key!,current))&&IsReady(watch,current,key!,focus)&&
                                (foreground?current.Current.HasKeyboardFocus:focus==FocusedHandle(watch.Id))){
                                watch.ReadyFocus=focus;
                                ready=key;
                            }
                        }
                    }catch(ElementNotAvailableException){ /* 正在替换控件，等下一次有效观察。 */ }
                    // 查询期间若收到变化，不能先发出就绪通知再撤回。待下一次完整取样。
                    var valid=ready!=null&&watch.Live&&Interlocked.Read(ref revision)==before;
                    watch.ReadyElement=valid?ready:null;
                    Interlocked.Exchange(ref watch.ReadyAt,valid?Environment.TickCount64:0);
                    if(valid&&Interlocked.Read(ref revision)!=before){
                        valid=false;
                        Interlocked.Exchange(ref watch.ReadyAt,0);
                    }
                    watch.Notify(valid);
                    signal.WaitOne(45);
                }
            } finally {
                if(hook!=0)await events.Invoke(_=>UnhookWinEvent(hook),CancellationToken.None);
                GC.KeepAlive(notify);
            }
        }catch(Exception){/* 不支持自动化时不缩短原计时。 */}
        finally{watch.Close();observationSlots.Release();}
    }

    private static bool IsReady(Readiness watch,AutomationElement element,string key,nint focus)
    {
        var info=element.Current;
        if(info.IsPassword||(focus==0?!info.HasKeyboardFocus:info.NativeWindowHandle!=focus)||!info.IsEnabled||info.ControlType!=ControlType.Edit||
            !element.TryGetCurrentPattern(ValuePattern.Pattern,out var v)||v is not ValuePattern field||field.Current.IsReadOnly)return false;
        if(watch.Element.Length>0&&watch.Element!=key)return false;
        if(watch.Kind is "edit" or "freshEdit"){
            if(watch.Operation=="address"){
                if(info.AutomationId!="addressEditBox"&&info.AutomationId!="omnibox")return false;
            }else if(watch.Kind!="freshEdit"&&watch.Element.Length==0&&watch.Operation!="selectAll")return false;
        }
        var text=field.Current.Value;
        if(watch.Kind is not ("edit" or "freshEdit"))return text.Length<=10000&&ValueDigest(text)==watch.Digest;
        if(text.Length==0)return true;
        if(focus!=0)return false; // 后台编辑框的选区查询可能触发系统切焦。
        if(text.Length>10000||!element.TryGetCurrentPattern(TextPattern.Pattern,out var t)||t is not TextPattern pattern)return false;
        var selection=pattern.GetSelection();
        return selection.Length==1&&selection[0].GetText(10001)==text;
    }
}
