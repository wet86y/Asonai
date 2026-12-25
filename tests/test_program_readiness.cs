// 隔离的原生就绪测试，仅使用本进程的隐藏或不可激活窗口，不发送键鼠输入。
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Forms = System.Windows.Forms;
using System.Windows.Automation;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    internal static int CheckWaits()
    {
        using var window = new Forms.Form { Text="pending", ShowInTaskbar=false };
        var id=window.Handle;
        var pid=(uint)Process.GetCurrentProcess().Id;
        var connection=new ClientState();
        using var app=new AppState("test","test","test",default!,true,"");
        connection.Apps.Add("test",app);
        app.Windows.Add(id,new WindowState(new ResolvedWindow(id,"test",null,"test",pid,null)));
        var bridge=new DeviceBridge(null!,connection,null!,"test");
        var p=Json(new{appHandle="test",windowId=id.ToString(),key="Enter"});
        void Check(string expected,string actual){
            if(expected!=actual)throw new Exception(expected+" != "+actual);
        }
        var results=new List<double>();
        for(int i=0;i<8;i++){
            window.Text="pending";
            var ticket=bridge.RememberReadiness("pressKey",p)??throw new Exception("no ticket");
            var q=Json(new{ticket,kind="title",title="ready"});
            Check("unavailable",bridge.ReadinessStatus(Json(new{ticket="bad",kind="title",title="ready"})));
            Check("pending",bridge.ReadinessStatus(q));
            window.Text="ready";
            var clock=Stopwatch.StartNew();
            Check("ready",bridge.ReadinessStatus(q));
            Check("ready",bridge.ReadinessStatus(Json(new{ticket,kind="title",title=new[]{"other","ready"}})));
            results.Add(clock.Elapsed.TotalMilliseconds);
            bridge.ClearReadiness();
            Check("unavailable",bridge.ReadinessStatus(q));
        }
        var moved=bridge.RememberReadiness("manageWindow",Json(new{appHandle="test",windowId=id.ToString(),operation="move",x=window.Left,y=window.Top}));
        Check("ready",bridge.ReadinessStatus(Json(new{ticket=moved,kind="window",title=""})));
        var close=bridge.RememberReadiness("manageWindow",Json(new{appHandle="test",windowId=id.ToString(),operation="close"}));
        var status=Json(new{ticket=close,kind="window",title=""});
        Check("pending",bridge.ReadinessStatus(status));
        window.Dispose();
        Check("ready",bridge.ReadinessStatus(status));
        Console.WriteLine(Json(new{samples=results,closed=true,control=CheckControlWaits()}));
        return 0;
    }

    private sealed class ReadinessTestWindow : Forms.Form
    {
        protected override bool ShowWithoutActivation => true;
        protected override Forms.CreateParams CreateParams {
            get {
                var parameters=base.CreateParams;
                parameters.ExStyle|=0x08000000; // WS_EX_NOACTIVATE（不可激活窗口）
                return parameters;
            }
        }
    }

    private static object CheckControlWaits()
    {
        using var shown=new ManualResetEventSlim();
        ReadinessTestWindow? window=null;
        Exception? failure=null;
        var thread=new Thread(()=>{
            try {
                using var fixture=new ReadinessTestWindow { Text="VoxLock 控件测试",ShowInTaskbar=false,
                    FormBorderStyle=Forms.FormBorderStyle.FixedToolWindow,StartPosition=Forms.FormStartPosition.Manual,
                    ClientSize=new System.Drawing.Size(160,90) };
                var area=Forms.Screen.PrimaryScreen!.WorkingArea;
                fixture.Location=new(area.Right-fixture.Width,area.Bottom-fixture.Height);
                window=fixture;
                fixture.Shown+=(_,_)=>shown.Set();
                Forms.Application.Run(fixture);
            } catch(Exception error) {failure=error;shown.Set();}
        }){IsBackground=true};
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        DeviceBridge? bridge=null;
        try {
            if(!shown.Wait(5000)||window==null||failure!=null)throw new Exception("测试窗口无法就绪",failure);
            var fixture=window;
            var id=(nint)fixture.Invoke(new Func<nint>(()=>fixture.Handle));
            var pid=(uint)Process.GetCurrentProcess().Id;
            var connection=new ClientState();
            using var app=new AppState("test","test","test",default!,true,"");
            connection.Apps.Add("test",app);
            app.Windows.Add(id,new WindowState(new ResolvedWindow(id,"test",null,"test",pid,null)));
            bridge=new DeviceBridge(null!,connection,null!,"test");
            void Check(string expected,string actual){
                if(expected!=actual)throw new Exception(expected+" != "+actual);
            }
            (string Ticket,JsonElement Query) Listen(string name){
                var refresh=Json(new{appHandle="test",windowId=id.ToString(CultureInfo.InvariantCulture),key="F5"});
                var ticket=bridge.RememberReadiness("pressKey",refresh)??throw new Exception("无刷新就绪票号");
                var query=Json(new{ticket,kind="control",title="",selector=new{role="Edit",name},waitMs=2000});
                Check("listening",bridge.ReadinessStatus(query));
                return(ticket,query);
            }
            void Add(string name,int count)=>fixture.Invoke(new Action(()=>{
                fixture.SuspendLayout();
                try {
                    for(int i=0;i<count;i++)fixture.Controls.Add(new Forms.TextBox{AccessibleName=name,
                        Location=new(8,8+i*30),Width=130});
                } finally {fixture.ResumeLayout();}
            }));
            void ClearControls()=>fixture.Invoke(new Action(()=>{
                foreach(var child in fixture.Controls.Cast<Forms.Control>().ToArray())child.Dispose();
            }));
            void Recycle(){
                bridge.ClearReadiness();
                if(!SpinWait.SpinUntil(()=>observationSlots.CurrentCount==2,2000))throw new Exception("监听槽未回收");
            }
            if(Win32.GetForegroundWindow()==id)throw new Exception("测试窗口意外取得前台焦点");

            var delayed=Listen("延迟出现的输入控件");
            double wakeMilliseconds;
            using(var notice=EventWaitHandle.OpenExisting(@"Local\VoxLock.Readiness."+delayed.Ticket)){
                if(!SpinWait.SpinUntil(()=>bridge.readiness?.SawAbsence==true,1500))throw new Exception("未观察到控件缺失");
                if(notice.WaitOne(0))throw new Exception("控件尚未出现却已收到就绪通知");
                var clock=Stopwatch.StartNew();
                Add("延迟出现的输入控件",1);
                if(!notice.WaitOne(1500))throw new Exception("控件出现后未收到就绪通知");
                wakeMilliseconds=clock.Elapsed.TotalMilliseconds;
                Check("ready",bridge.ReadinessStatus(delayed.Query));
                Recycle();
                Check("unavailable",bridge.ReadinessStatus(delayed.Query));
            }
            ClearControls();

            Add("刷新前已有的输入控件",1);
            var replaced=Listen("刷新前已有的输入控件");
            using(var notice=EventWaitHandle.OpenExisting(@"Local\VoxLock.Readiness."+replaced.Ticket)){
                if(!SpinWait.SpinUntil(()=>bridge.readiness?.FirstElement!=null,1500))throw new Exception("未观察到既有控件");
                if(notice.WaitOne(200))throw new Exception("刷新前已有的控件被误判就绪");
                Check("listening",bridge.ReadinessStatus(replaced.Query));
                ClearControls();
                if(!SpinWait.SpinUntil(()=>bridge.readiness?.SawAbsence==true,1000))throw new Exception("未观察到旧控件消失");
                Add("刷新前已有的输入控件",1);
                if(!notice.WaitOne(1000))throw new Exception("已替换的控件未收到就绪通知");
                Check("ready",bridge.ReadinessStatus(replaced.Query));
                Recycle();
            }
            ClearControls();

            var duplicate=Listen("同名输入控件");
            using(var notice=EventWaitHandle.OpenExisting(@"Local\VoxLock.Readiness."+duplicate.Ticket)){
                if(!SpinWait.SpinUntil(()=>bridge.readiness?.SawAbsence==true,1500))throw new Exception("未观察到同名控件缺失");
                Add("同名输入控件",2);
                if(notice.WaitOne(250))throw new Exception("同名控件不唯一却收到就绪通知");
                Check("listening",bridge.ReadinessStatus(duplicate.Query));
                Recycle();
                Check("unavailable",bridge.ReadinessStatus(duplicate.Query));
            }
            ClearControls();

            var cancelled=Listen("不会出现的输入控件");
            var eventName=@"Local\VoxLock.Readiness."+cancelled.Ticket;
            using(var notice=EventWaitHandle.OpenExisting(eventName)){
                Recycle();
                if(!notice.WaitOne(500))throw new Exception("清理时未唤醒等待者");
                Check("unavailable",bridge.ReadinessStatus(cancelled.Query));
            }
            if(EventWaitHandle.TryOpenExisting(eventName,out var retained)){
                retained.Dispose();throw new Exception("就绪事件未回收");
            }
            if(Win32.GetForegroundWindow()==id)throw new Exception("控件观察意外取得前台焦点");
            var hits=new List<string>();
            var tree=(Forms.TreeView)fixture.Invoke(new Func<Forms.TreeView>(()=>{
                var view=new Forms.TreeView{Name="orders",Dock=Forms.DockStyle.Fill};
                fixture.Controls.Add(view);
                foreach(var text in new[]{"1","2","4821","4","5","6","7006"})view.Nodes.Add(text).Nodes.Add("明细");
                view.AfterExpand+=(_,args)=>hits.Add(args.Node.Text);
                return view;
            }));
            var treeHandle=(nint)fixture.Invoke(new Func<nint>(()=>tree.Handle));
            var container=AutomationElement.FromHandle(treeHandle).Current.AutomationId;
            if(string.IsNullOrWhiteSpace(container))throw new Exception("测试树未提供容器编号");
            fixture.Invoke(new Action(()=>{
                tree.Nodes[2].Text="7006";
                tree.Nodes[6].Text="4821";
            }));
            var command=Json(new{containerId=container,rowRole="TreeItem",recordName="4821"});
            var focus=Win32.GetForegroundWindow();
            var cursor=Forms.Cursor.Position;
            var elapsed=Stopwatch.StartNew();
            var first=Json(bridge.ExpandRecord(id,command,default));
            var second=Json(bridge.ExpandRecord(id,command,default));
            if(!Flag(first,"dispatched")||Flag(second,"dispatched")||!Flag(second,"satisfied"))
                throw new Exception("已展开状态或派发不符");
            var identity=WindowIdentity.Read(id);
            var treeElement=AutomationElement.FromHandle(treeHandle);
            var sceneProof=new {processId=identity.Pid,className=identity.Class,executablePath=identity.Path,
                path=new[]{new {role="Tree",name=treeElement.Current.Name,automationId=container},
                    new {role="TreeItem",name="4821",automationId=""}}};
            var target=treeElement.FindFirst(TreeScope.Children,new PropertyCondition(AutomationElement.NameProperty,"4821"));
            var selector=Json(new {processId=identity.Pid,className=identity.Class,executablePath=identity.Path,
                path=new[]{sceneProof.path[0],new {role="TreeItem",name="4821",automationId=target.Current.AutomationId}}});
            var select=Json(new {proof=selector,action="select"});
            var selected=Json(bridge.SceneAction(id,select,default));
            if(!Flag(selected,"dispatched")&&!Flag(selected,"satisfied"))throw new Exception("现场选择未派发");
            var selectedName=(string)fixture.Invoke(new Func<string>(()=>tree.SelectedNode?.Text??""));
            if(selectedName!="4821"||!Flag(Json(bridge.SceneAction(id,select,default)),"satisfied"))
                throw new Exception("现场引用命中错误或重复选择");
            try{bridge.SceneAction(id,Json(new {proof=selector,action="setValue",value="错误"}),default);
                throw new Exception("不支持的写入不应生效");}
            catch(DeepSeek.Cua.Protocol.NativeFailure error)when(error.Code=="UNSUPPORTED"){}
            fixture.Invoke(new Action(()=>tree.Nodes[2].Text="4821"));
            try{bridge.ExpandRecord(id,command,default);throw new Exception("重复记录不应执行");}
            catch(DeepSeek.Cua.Protocol.NativeFailure error)when(error.Code=="RECORD_CHANGED"){}
            var edit=(Forms.TextBox)fixture.Invoke(new Func<Forms.TextBox>(()=>{
                var box=new Forms.TextBox{Name="safeEdit",AccessibleName="输入框",Text="原始值"};
                fixture.Controls.Add(box);box.BringToFront();
                return box;
            }));
            var editHandle=(nint)fixture.Invoke(new Func<nint>(()=>edit.Handle));
            var editElement=AutomationElement.FromHandle(editHandle);
            var editAction=Json(new {action="setValue",value="代理内容",proof=new{
                processId=identity.Pid,className=identity.Class,executablePath=identity.Path,editProof=ValueDigest("原始值"),
                path=new[]{new {role="Edit",name=editElement.Current.Name,automationId=editElement.Current.AutomationId}}}});
            fixture.Invoke(new Action(()=>edit.Text="用户新值"));
            try{bridge.SceneAction(id,editAction,default);throw new Exception("用户编辑被覆盖");}
            catch(DeepSeek.Cua.Protocol.NativeFailure error)when(error.Code=="VALUE_CHANGED"){}
            if((string)fixture.Invoke(new Func<string>(()=>edit.Text))!="用户新值")throw new Exception("原值检查失败");
            var regions=Json(new[]{
                new {elementId="parent",receiver=1,rect=new{x=-100,y=0,width=200,height=100}},
                new {elementId="child",receiver=2,rect=new{x=-40,y=5,width=30,height=20}}});
            SceneInput.Arm(id,pid,regions);
            SceneInput.Record(id,pid,0,DesktopActivity.GetTickCount64(),(10u<<16)|65516u,false);
            if(SceneInput.Take(id,pid)!="child"||SceneInput.Take(id,pid)!=null)throw new Exception("负坐标命中或消费失败");
            SceneInput.Arm(id,pid,regions);
            SceneInput.Record(id,pid,2,DesktopActivity.GetTickCount64(),null,true);
            SceneInput.Record(id,pid,1,DesktopActivity.GetTickCount64(),null,true);
            if(SceneInput.Take(id,pid)!=null)throw new Exception("多个接收者不能归因到单个控件");
            if(Win32.GetForegroundWindow()!=focus||cursor!=Forms.Cursor.Position)throw new Exception("展开影响了前台或指针");
            return new{delayed=true,replaced=true,ambiguous=true,cancelled=true,wakeMilliseconds,hits,selectedName,
                recordPosition=first.GetProperty("position").GetInt32(),recordMs=elapsed.Elapsed.TotalMilliseconds};
        } finally {
            bridge?.ClearReadiness();
            if(window!=null&&!window.IsDisposed)window.BeginInvoke(new Action(window.Close));
            if(!thread.Join(5000))throw new Exception("测试窗体线程未退出");
        }
    }
}
