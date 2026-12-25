// 业务批次只沿官方应用、窗口、快照执行，不签发另一套观察票据。
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Automation;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed class ProgramStepFailure(object evidence,bool unknown) : Exception("正文替换未验证")
{ internal object Evidence {get;}=evidence; internal bool Unknown {get;}=unknown; }

internal sealed partial class DeviceBridge
{
    private static readonly HashSet<string> BusinessMethods=new(StringComparer.Ordinal){"waitWindow","findControl","waitControl","replaceTextVerified"};
    private static bool ReplacementUnknown(JsonElement result) => !Flag(result,"restored") &&
        (!result.TryGetProperty("textMatches",out var matches) || matches.ValueKind==JsonValueKind.Null);
    private async Task<object> ProgramBusiness(string method,JsonElement parameters,CancellationToken token)
    {
        var handle=Text(parameters,"appHandle");var app=state.App(handle);
        var id=checked((nint)long.Parse(Text(parameters,"windowId"),CultureInfo.InvariantCulture));
        var context=executor.Context(config,token);var window=Windows.Resolve(app,id,context);
        if (method != "replaceTextVerified") state.BeforeDelivery?.Invoke();
        var identity=WindowIdentity.Read(id);
        void Live(){token.ThrowIfCancellationRequested();DesktopSession.RequireInteractive();var current=WindowIdentity.Read(id);
            if(current.Pid!=identity.Pid||current.Class!=identity.Class||current.Path!=identity.Path)throw Reject("WINDOW_CHANGED");}
        var duration=parameters.TryGetProperty("timeoutMs",out var timeout)?timeout.GetInt32():3000;
        var until=Environment.TickCount64+duration;
        if(method=="waitWindow"){
            while(true){
                Live();var matches=new List<WindowIdentity>();
                if(!Win32.EnumWindows((candidate,_)=>{if(RelatedWindow(candidate,4)==id&&DesktopWindows.Eligible(candidate)){
                    try{var row=WindowIdentity.Read(candidate);if(row.Pid==identity.Pid&&row.Title==Text(parameters,"title"))matches.Add(row);}catch(NativeFailure){}
                }return true;},0))throw Reject("WINDOW_CHANGED");
                if(matches.Count>1)throw Reject("AMBIGUOUS_WINDOW");
                if(matches.Count==1){var selected=matches[0];Windows.Resolve(app,selected.Id,context);Live();
                    if(RelatedWindow(selected.Id,4)!=id||WindowIdentity.Read(selected.Id)!=selected)throw Reject("WINDOW_CHANGED");
                    return new{appHandle=handle,windowId=selected.Id.ToString(CultureInfo.InvariantCulture),parentWindowId=id.ToString(CultureInfo.InvariantCulture)};}
                if(Environment.TickCount64>=until)throw Reject("CONDITION_TIMEOUT");await Task.Delay(100,token);
            }
        }
        if(method=="findControl"){
            var role=Role(Text(parameters,"role"));var name=Text(parameters,"name");
            using var waiting=CancellationTokenSource.CreateLinkedTokenSource(token);
            waiting.CancelAfter(duration);
            var candidate=await context.Mta.Invoke(()=>{
                var root=AutomationElement.FromHandle(id);using var changed=new AutoResetEvent(false);
                StructureChangedEventHandler notify=(_,_)=>{try{changed.Set();}catch(ObjectDisposedException){}};
                var subscribed=false;var attempted=false;
                try{
                    while(true){
                        waiting.Token.ThrowIfCancellationRequested();Live();if(Environment.TickCount64>=until)throw Reject("CONDITION_TIMEOUT");
                        var pending=new Stack<AutomationElement>();pending.Push(root);var matches=new List<string>();int count=0;
                        while(pending.Count>0){
                            waiting.Token.ThrowIfCancellationRequested();if(Environment.TickCount64>=until)throw Reject("CONDITION_TIMEOUT");
                            if(++count>2000)throw Reject("INCOMPLETE_OBSERVATION");var element=pending.Pop();
                            if(element.Current.ControlType==role&&element.Current.Name==name){
                                var key=WindowNotifications.Id(element.GetRuntimeId());if(key is null)throw Reject("CONTROL_CHANGED");matches.Add(key);
                                if(matches.Count>1)throw Reject("AMBIGUOUS_CONTROL");
                            }
                            var child=TreeWalker.ControlViewWalker.GetFirstChild(element);
                            while(child is not null){if(pending.Count+count>=2000)throw Reject("INCOMPLETE_OBSERVATION");pending.Push(child);child=TreeWalker.ControlViewWalker.GetNextSibling(child);}
                        }
                        if(matches.Count==1)return matches[0];
                        // 目标已出现时不再建立临时订阅。首次未命中才订阅，并立即复查订阅期间的变化。
                        if(!attempted){
                            attempted=true;
                            try{Automation.AddStructureChangedEventHandler(root,TreeScope.Subtree,notify);subscribed=true;}
                            catch(Exception error)when(error is InvalidOperationException or COMException or ElementNotAvailableException){}
                            continue;
                        }
                        var remaining=until-Environment.TickCount64;if(remaining<=0)throw Reject("CONDITION_TIMEOUT");
                        WaitHandle.WaitAny([changed,waiting.Token.WaitHandle],(int)Math.Min(250,remaining));
                    }
                }finally{if(subscribed)Automation.RemoveStructureChangedEventHandler(root,notify);}
            },waiting.Token);
            Live();if(Environment.TickCount64>=until)throw Reject("CONDITION_TIMEOUT");
            var observation=Json(await ProgramOperation(Json(new {method="getState",@params=new {appHandle=handle,windowId=id.ToString(CultureInfo.InvariantCulture),maxElements=2000,maxDepth=100,includeMenus=true}}),waiting.Token));
            if(Flag(observation.GetProperty("value"),"truncated")||Flag(observation.GetProperty("value"),"hasUnreadableElements"))throw Reject("INCOMPLETE_OBSERVATION");
            return await context.Mta.Invoke(()=>{
                Live();waiting.Token.ThrowIfCancellationRequested();if(Environment.TickCount64>=until)throw Reject("CONDITION_TIMEOUT");
                var snapshot=app.Snapshots[id];Accessibility.RequireSnapshot(app,snapshot.Id,id);
                var matches=snapshot.Elements.Where(pair=>pair.Value.Element.Current.ControlType==role&&pair.Value.Element.Current.Name==name).Take(2).ToArray();
                if(matches.Length!=1||matches[0].Key!=candidate)throw Reject(matches.Length>1?"AMBIGUOUS_CONTROL":"CONTROL_CHANGED");
                var pair=matches[0];RequireMember(pair.Value.Element,id,pair.Key);
                return new {appHandle=handle,windowId=id.ToString(CultureInfo.InvariantCulture),snapshotId=snapshot.Id,elementId=pair.Key,
                    canInvoke=pair.Value.Element.GetCurrentPropertyValue(AutomationElement.IsInvokePatternAvailableProperty) is true};
            },waiting.Token);
        }
        var snapshotId=Text(parameters,"snapshotId");var elementId=Text(parameters,"elementId");
        if(method=="replaceTextVerified"){
            var key=handle+":"+id+":"+snapshotId;
            await context.Mta.Invoke(()=>{
                Live();var element=Accessibility.Element(app,window,snapshotId,elementId,context).Element;
                if(element.Current.IsPassword)throw Reject("PASSWORD_PROTECTED");
                var cached=element.GetCachedPropertyValue(ValuePattern.ValueProperty,true);
                if(!editValues.TryGetValue(key,out var values)){values=new(StringComparer.Ordinal);editValues.Add(key,values);}
                if(!values.ContainsKey(elementId)){
                    if(cached is not string prior)throw Reject("VALUE_UNAVAILABLE");values[elementId]=ValueDigest(prior);
                }
                return true;
            },token);
            var result=Json(await ReplaceText(parameters,app,window,context,key));
            if(!Flag(result,"textMatches")||Flag(result,"restored"))throw new ProgramStepFailure(result,ReplacementUnknown(result));
            return result;
        }
        var condition=Text(parameters,"condition");var expected=Text(parameters,"value");
        return await context.Mta.Invoke<object>(()=>{
            Live();var element=Accessibility.Element(app,window,snapshotId,elementId,context).Element;
            using var signal=new AutoResetEvent(false);
            AutomationPropertyChangedEventHandler changed=(_,_)=>{try{signal.Set();}catch(ObjectDisposedException){}};
            var subscribed=false;var attempted=false;
            try{
                while(true){
                    Live();Accessibility.RequireSnapshot(app,snapshotId,id);
                    try{
                        RequireMember(element,id,elementId);var enabled=element.Current.IsEnabled;var focused=element.Current.HasKeyboardFocus;
                        string? value=null;bool truncated=false;
                        if(condition is "read" or "value"){
                            if(element.Current.IsPassword)throw Reject("PASSWORD_PROTECTED");
                            if(element.TryGetCurrentPattern(ValuePattern.Pattern,out var pattern)){
                                var text=((ValuePattern)pattern).Current.Value;value=Clip(text,2048,out truncated);
                            }
                        }
                        if(condition=="read"||condition=="value"&&!truncated&&value==expected||condition=="enabled"&&enabled||condition=="disabled"&&!enabled||condition=="focused"&&focused)
                            return new {appHandle=handle,windowId=id.ToString(CultureInfo.InvariantCulture),snapshotId,elementId,condition,enabled,focused,value,truncated};
                    }catch(ElementNotAvailableException)when(condition=="gone"){Live();return new {appHandle=handle,windowId=id.ToString(CultureInfo.InvariantCulture),condition,gone=true};}
                    var remaining=until-Environment.TickCount64;if(remaining<=0)throw Reject("CONDITION_TIMEOUT");
                    if(!attempted){
                        attempted=true;
                        try{Automation.AddAutomationPropertyChangedEventHandler(element,TreeScope.Element,changed,AutomationElement.IsEnabledProperty,AutomationElement.HasKeyboardFocusProperty,ValuePattern.ValueProperty);subscribed=true;}
                        catch(Exception error)when(error is InvalidOperationException or COMException or ElementNotAvailableException){}
                        continue;
                    }
                    WaitHandle.WaitAny([signal,token.WaitHandle],(int)Math.Min(250,remaining));
                }
            }finally{if(subscribed)Automation.RemoveAutomationPropertyChangedEventHandler(element,changed);}
        },token);
    }
}
