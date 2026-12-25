// 同屏展开按原窗口、唯一容器和记录重新解析。位置语义单独处理，绝不补点旧坐标。
using System.Text.Json;
using System.Windows.Automation;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    private static int MatchRecord(string[] names,string name,int position)
    {
        if(position>0)return position<=names.Length?position-1:-1;
        var found=Array.IndexOf(names,name);
        return found>=0&&Array.LastIndexOf(names,name)==found?found:-1;
    }

    private static bool CheckRecordSelection()
    {
        string[] rows=["1","2","7006","4","5","6","4821"];
        return MatchRecord(rows,"4821",0)==6 && MatchRecord(rows,"",3)==2 &&
            MatchRecord(["展开","展开"],"展开",0)==-1 && MatchRecord(rows,"缺失",0)==-1 &&
            MatchRecord(rows,"",8)==-1;
    }

    private object ExpandRecord(nint id,JsonElement fields,CancellationToken token)
    {
        var original=WindowIdentity.Read(id);
        var role=Role(Text(fields,"rowRole"));
        var containerId=Text(fields,"containerId");
        var name=Text(fields,"recordName");
        var position=fields.TryGetProperty("position",out var index)?index.GetInt32():0;
        var button=Text(fields,"buttonName");
        var walker=TreeWalker.ControlViewWalker;
        IEnumerable<AutomationElement> Children(AutomationElement parent){
            for(var child=walker.GetFirstChild(parent);child!=null;child=walker.GetNextSibling(child)){
                token.ThrowIfCancellationRequested();
                yield return child;
            }
        }
        AutomationElement Unique(IEnumerable<AutomationElement> candidates){
            var matches=candidates.Take(2).ToArray();
            if(matches.Length!=1)throw Reject(matches.Length==0?"CONTROL_CHANGED":"AMBIGUOUS_CONTROL");
            return matches[0];
        }
        (AutomationElement Container,AutomationElement Row,AutomationElement Control,int Position) Resolve(){
            token.ThrowIfCancellationRequested();
            var root=AutomationElement.FromHandle(id);
            var containers=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.AutomationIdProperty,containerId));
            var parent=Unique(containers.Cast<AutomationElement>());
            var rows=Children(parent).Where(item=>item.Current.ControlType==role).ToArray();
            var at=MatchRecord(rows.Select(item=>item.Current.Name).ToArray(),name,position);
            if(at<0)throw Reject("RECORD_CHANGED");
            var row=rows[at];
            var target=button.Length==0?row:Unique(Children(row).Where(item=>
                item.Current.ControlType==ControlType.Button&&item.Current.Name==button));
            return (parent,row,target,at+1);
        }
        var first=Resolve();
        if(!first.Control.TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out var supported))
            throw Reject("UNSUPPORTED");
        var pattern=(ExpandCollapsePattern)supported;
        var current=Resolve();
        if(!Automation.Compare(first.Container,current.Container)||!Automation.Compare(first.Row,current.Row)||
            !Automation.Compare(first.Control,current.Control))throw Reject("CONTROL_CHANGED");
        RequireMember(current.Control,id,WindowNotifications.Id(current.Control.GetRuntimeId())??"");
        var actual=WindowIdentity.Read(id);
        if(original.Pid!=actual.Pid||original.Class!=actual.Class||original.Path!=actual.Path)throw Reject("WINDOW_CHANGED");
        if(current.Container.Current.AutomationId!=containerId||current.Row.Current.ControlType!=role||
            position==0&&current.Row.Current.Name!=name||button.Length>0&&current.Control.Current.Name!=button)
            throw Reject("RECORD_CHANGED");
        var before=pattern.Current.ExpandCollapseState;
        if(before==ExpandCollapseState.Expanded)return new {dispatched=false,satisfied=true,position=current.Position};
        if(before!=ExpandCollapseState.Collapsed||!current.Control.Current.IsEnabled)throw Reject("CONTROL_CHANGED");
        state.BeforeDelivery?.Invoke();
        pattern.Expand();
        return new {dispatched=true,position=current.Position,verification="read_current_state"};
    }
    // 现场引用只携带原窗口的结构证据。每一层均在原父项下重查，行号变化不参与匹配。
    private object SceneAction(nint id,JsonElement fields,CancellationToken token)
    {
        var proof=fields.GetProperty("proof");
        var path=proof.GetProperty("path").EnumerateArray().ToArray();
        if(path.Length==0)throw Reject("CONTROL_CHANGED");
        void CheckWindow(){
            token.ThrowIfCancellationRequested();
            var actual=WindowIdentity.Read(id);
            if(actual.Pid!=proof.GetProperty("processId").GetUInt32()||actual.Class!=Text(proof,"className")||
                !string.Equals(actual.Path??"",Text(proof,"executablePath"),StringComparison.OrdinalIgnoreCase))
                throw Reject("WINDOW_CHANGED");
        }
        var walker=TreeWalker.ControlViewWalker;
        bool Matches(AutomationElement item,JsonElement part){
            var now=item.Current;
            return now.ControlType==Role(Text(part,"role")) && now.AutomationId==Text(part,"automationId")
                && now.Name==Text(part,"name");
        }
        AutomationElement Resolve(){
            CheckWindow();
            var parent=AutomationElement.FromHandle(id);
            foreach(var part in path){
                AutomationElement? match=null;
                for(var child=walker.GetFirstChild(parent);child!=null;child=walker.GetNextSibling(child)){
                    token.ThrowIfCancellationRequested();
                    if(!Matches(child,part))continue;
                    if(match!=null)throw Reject("AMBIGUOUS_CONTROL");
                    match=child;
                }
                parent=match??throw Reject("CONTROL_CHANGED");
            }
            return parent;
        }
        var target=Resolve();
        var action=Text(fields,"action");
        var kind=action switch {
            "invoke"=>InvokePattern.Pattern, "select"=>SelectionItemPattern.Pattern,
            "setValue"=>ValuePattern.Pattern, _=>ExpandCollapsePattern.Pattern
        };
        if(!target.TryGetCurrentPattern(kind,out var pattern))throw Reject("UNSUPPORTED");
        var live=Resolve();
        if(!Automation.Compare(target,live))throw Reject("CONTROL_CHANGED");
        RequireMember(live,id,WindowNotifications.Id(live.GetRuntimeId())??"");
        CheckWindow();
        if(!live.Current.IsEnabled||live.Current.IsPassword)throw Reject("CONTROL_CHANGED");
        Action send;
        switch(pattern){
            case InvokePattern invoke: send=invoke.Invoke;break;
            case SelectionItemPattern selection:
                if(selection.Current.IsSelected)return new {dispatched=false,satisfied=true};
                send=selection.Select;break;
            case ExpandCollapsePattern expand:
                var before=expand.Current.ExpandCollapseState;
                var opening=action=="expand";
                if(before==(opening?ExpandCollapseState.Expanded:ExpandCollapseState.Collapsed))
                    return new {dispatched=false,satisfied=true};
                if(before is not (ExpandCollapseState.Collapsed or ExpandCollapseState.Expanded))throw Reject("CONTROL_CHANGED");
                send=opening?expand.Expand:expand.Collapse;break;
            case ValuePattern edit:
                var current=edit.Current;
                var value=fields.GetProperty("value").GetString()!;
                if(current.IsReadOnly||ValueDigest(current.Value)!=Text(proof,"editProof"))throw Reject("VALUE_CHANGED");
                if(current.Value==value)return new {dispatched=false,satisfied=true};
                send=()=>edit.SetValue(value);break;
            default:throw Reject("UNSUPPORTED");
        }
        state.BeforeDelivery?.Invoke();
        send();
        return new {dispatched=true,verification="read_current_state"};
    }
}
// 仅缓存上一帧已披露控件的几何和原生接收者。原始输入内容、鼠标轨迹不入队。
internal static class SceneInput
{
    private sealed record Region(string Id,int Receiver,int X,int Y,int Width,int Height);
    private sealed class View(long since,Region[] regions){
        internal readonly long Since=since;
        internal readonly Region[] Regions=regions;
        internal string? Hit;
    }
    private static readonly Dictionary<(nint,uint),View> Views=new();
    internal static void Arm(nint id,uint pid,JsonElement elements){
        var regions=new List<Region>();
        foreach(var element in elements.EnumerateArray()){
            var rect=element.GetProperty("rect");
            int Field(string key)=>rect.GetProperty(key).GetInt32();
            int receiver=element.TryGetProperty("receiver",out var field)&&field.ValueKind==JsonValueKind.Number?field.GetInt32():0;
            regions.Add(new(element.GetProperty("elementId").GetString()!,receiver,Field("x"),Field("y"),Field("width"),Field("height")));
        }
        var now=DesktopActivity.GetTickCount64();
        var view=new View(now,regions.ToArray());
        lock(Views){
            foreach(var key in Views.Where(pair=>now-pair.Value.Since>30000).Select(pair=>pair.Key).ToArray())Views.Remove(key);
            if(Views.Count>=64)Views.Remove(Views.Keys.First());
            Views[(id,pid)]=view;
        }
    }
    internal static void Record(nint id,uint pid,nint recipient,long time,uint? point,bool keyboard){
        View? view;
        lock(Views)Views.TryGetValue((id,pid),out view);
        if(view==null||time<view.Since||time-view.Since>30000||view.Hit=="")return;
        string? match=null;
        long smallest=long.MaxValue;
        foreach(var region in view.Regions){
            if(keyboard){
                if(region.Receiver==0||region.Receiver!=(int)recipient)continue;
            }else{
                if(point is not uint xy)break;
                var x=(short)xy;var y=(short)(xy>>16);
                if(x<region.X||y<region.Y||x>=(long)region.X+region.Width||y>=(long)region.Y+region.Height)continue;
            }
            var size=keyboard?1L:(long)region.Width*region.Height;
            if(size<smallest){match=region.Id;smallest=size;}
            else if(size==smallest)match=null;
        }
        lock(Views)view.Hit=view.Hit==null||view.Hit==match?match??"":"";
    }
    internal static string? Take(nint id,uint pid){
        lock(Views){
            if(!Views.TryGetValue((id,pid),out var view))return null;
            Views.Remove((id,pid));
            return DesktopActivity.GetTickCount64()-view.Since<=30000&&view.Hit!=""?view.Hit:null;
        }
    }
}
