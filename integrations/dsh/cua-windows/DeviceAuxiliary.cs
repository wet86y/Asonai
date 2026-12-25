// 桌面辅助业务原生实现。普通资料和通知不跟随电脑操作提权。
using System.Diagnostics;
using System.Text.Json;
using System.Windows.Forms;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    private readonly Queue<string> retiredMaterialScopes = new();
    private string materialScope = "";
    private int desktopRevision = -1;
    private static double Timestamp() => (DateTime.UtcNow-new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc)).TotalSeconds;
    private static object Displays() => Screen.AllScreens.Select((screen,index)=>new {
        index,monitor_id=screen.DeviceName,primary=screen.Primary,
        rect=new {x=screen.Bounds.X,y=screen.Bounds.Y,width=screen.Bounds.Width,height=screen.Bounds.Height}
    }).ToArray();

    private static object ProcessOperation(JsonElement args)
    {
        if(Text(args,"action")=="kill") {
            int pid=args.GetProperty("pid").GetInt32();
            if(pid<=0 || args.TryGetProperty("name",out _))throw Reject("INVALID_ARGUMENT");
            var killed=new List<int>();
            try {using var process=Process.GetProcessById(pid);
                if(!Flag(args,"force")){
                    if(!Win32.OpenProcessToken(process.Handle,8,out var handle))throw Reject("PERMISSION_DENIED");
                    try{using var owner=new System.Security.Principal.WindowsIdentity(handle);using var current=System.Security.Principal.WindowsIdentity.GetCurrent();
                        if(owner.User!=current.User)throw Reject("FORCE_REQUIRED");}finally{Win32.CloseHandle(handle);}
                }
                process.Kill();killed.Add(pid);}
            catch(Exception error) when(error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { }
            return new {action="kill",killedPids=killed};
        }
        if(Text(args,"action")!="list")throw Reject("INVALID_ARGUMENT");
        var rows=new List<object>();
        foreach(var process in Process.GetProcesses().OrderBy(p=>p.Id)) {
            using(process) {
                try {
                    string? path=null,title=null;
                    try {path=process.MainModule?.FileName;}catch(System.ComponentModel.Win32Exception){}catch(InvalidOperationException){}
                    try {if(process.MainWindowHandle!=IntPtr.Zero)title=process.MainWindowTitle;}catch(InvalidOperationException){}
                    rows.Add(new {pid=process.Id,name=process.ProcessName,executablePath=path,mainWindowTitle=title});
                }catch(InvalidOperationException){}
            }
        }
        if(!args.TryGetProperty("limit",out _))return new {action="list",processes=rows};
        return MetadataPage(rows,args,"processes");
    }

    private static object MetadataPage(List<object> rows,JsonElement args,string collection)
    {
        var offset=args.TryGetProperty("offset",out var raw)?raw.GetInt32():0;
        var limit=Limit(args,"limit",200,200);
        if(offset<0)throw Reject("INVALID_ARGUMENT");
        var items=new List<JsonElement>();int budget=220000;bool clipped=false;
        while(offset<rows.Count&&items.Count<limit) {
            var entry=JsonSerializer.Deserialize<Dictionary<string,JsonElement>>(Json(rows[offset]).GetRawText())!;
            foreach(var key in entry.Keys.ToArray()) {
                if(entry[key].ValueKind==JsonValueKind.String && entry[key].GetString() is {Length:>240} text) {
                    entry[key]=Json(Clip(text,240,out _));clipped=true;
                }
            }
            var value=Json(entry);int cost=value.GetRawText().Length*6;
            if(cost>budget)break;
            items.Add(value);budget-=cost;offset++;
        }
        var result=new Dictionary<string,object>{{collection,items},{"totalCount",rows.Count},{"truncated",offset<rows.Count},{"metadataTruncated",clipped},{"action","list"}};
        if(offset<rows.Count)result["nextOffset"]=offset;
        return result;
    }

    private static string ClipboardWriteText(string text)=>text.Length<=20000?text:throw Reject("INVALID_ARGUMENT");
    private static bool CheckAuxiliary(){
        if(ClipboardWriteText(new string('文',20000)).Length!=20000)return false;
        try{ClipboardWriteText(new string('文',20001));return false;}catch(NativeFailure){}
        var rows=Enumerable.Range(0,300).Select(index=>(object)new {pid=index,name=new string('字',800),executablePath=new string('路',800),mainWindowTitle=new string('文',800)}).ToList();
        var page=Json(MetadataPage(rows,Json(new {offset=0,limit=200}),"processes"));
        var next=page.GetProperty("nextOffset").GetInt32();
        if(!Flag(page,"truncated")||!Flag(page,"metadataTruncated")||next<=0||next>=200||page.GetRawText().Length*6>250000)return false;
        var follow=Json(MetadataPage(rows,Json(new {offset=next,limit=1}),"processes"));
        return follow.GetProperty("processes")[0].GetProperty("pid").GetInt32()==next;
    }

    private async Task<object> Auxiliary(string op,JsonElement args,CancellationToken token)
    {
        if(op=="apps") {
            var windows=Json(await Enumerate(token)).EnumerateArray().ToArray();
            var apps=new List<object>();
            foreach(var group in windows.GroupBy(item=>item.GetProperty("processId").GetUInt32())) {
                string name="";try{using var process=Process.GetProcessById(checked((int)group.Key));name=process.ProcessName;}catch(ArgumentException){}catch(InvalidOperationException){}
                apps.Add(new {processId=group.Key,name,executablePath=Text(group.First(),"executablePath"),windows=group.ToArray()});
            }
            return args.TryGetProperty("limit",out _)?MetadataPage(apps,args,"apps"):apps;
        }
        if(op=="process")return ProcessOperation(args);
        var context=executor.Context(config,token);
        if(op=="notify") {
            return await context.Sta.Invoke(_=>{
                var document=global::Windows.UI.Notifications.ToastNotificationManager.GetTemplateContent(global::Windows.UI.Notifications.ToastTemplateType.ToastText02);
                var nodes=document.GetElementsByTagName("text");
                nodes.Item(0).AppendChild(document.CreateTextNode(Text(args,"title")));
                nodes.Item(1).AppendChild(document.CreateTextNode(Text(args,"message")));
                var notifier=global::Windows.UI.Notifications.ToastNotificationManager.CreateToastNotifier(Text(args,"appId"));
                notifier.Show(new global::Windows.UI.Notifications.ToastNotification(document));
                return (object)new {shown=true};
            },token);
        }
        if(op=="clipboard")return await context.Sta.Invoke(_=>{
            var action=Text(args,"action");
            if(action=="get") {
                var value=VoiceMaterialClipboard.ReadCurrent();
                return (object)new {action,text=value?.text??"",truncated=value?.truncated??false};
            }
            if(action!="set")throw Reject("INVALID_ARGUMENT");
            var text=ClipboardWriteText(Text(args,"text"));
            VoiceMaterialClipboard.Write(()=>{if(text.Length==0)Clipboard.Clear();else Clipboard.SetText(text,TextDataFormat.UnicodeText);});
            return (object)new {action,text};
        },token);
        var now=Timestamp();var section=Text(args,"section");var scope=Text(args,"scope");
        if(section=="stop") {
            retiredMaterialScopes.Enqueue(scope);if(retiredMaterialScopes.Count>32)retiredMaterialScopes.Dequeue();
            VoiceMaterialClipboard.Stop(scope);return new {captured_at=now};
        }
        if(Flag(args,"watch")&&retiredMaterialScopes.Contains(scope))throw Reject("MATERIAL_SCOPE_RETIRED");
        if(section=="clipboard")return await context.Sta.Invoke(_=>(object)new {captured_at=now,items=VoiceMaterialClipboard.Read(scope,Flag(args,"watch"))},token);
        if(section=="overview")return new {captured_at=now,windows=await Enumerate(token),displays=Displays()};
        if(section=="processes") {
            var processes=Json(ProcessOperation(Json(new {action="list"}))).GetProperty("processes");
            var updates=new Dictionary<string,object>();
            if(Flag(args,"passive")&&Flag(args,"watch")) {
                try {updates["clipboard"]=await context.Sta.Invoke(_=>(object)new {captured_at=now,items=VoiceMaterialClipboard.Read(scope,true)},token);}
                catch(System.Runtime.InteropServices.ExternalException){}
                if(materialScope!=scope||desktopRevision!=VoiceMaterialClipboard.DesktopRevision) {
                    updates["overview"]=new {captured_at=now,windows=await Enumerate(token),displays=Displays()};
                    materialScope=scope;desktopRevision=VoiceMaterialClipboard.DesktopRevision;
                }
            }
            return new {captured_at=now,items=processes,updates};
        }
        throw Reject("INVALID_ARGUMENT");
    }
}
