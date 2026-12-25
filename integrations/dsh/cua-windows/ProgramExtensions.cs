// 官方程序会话中的业务扩展；不创建第二套自动化快照或脚本执行器。
using System.Globalization;
using System.Text.Json;
using System.Windows.Automation;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal sealed class ProgramBatchFailure(bool unknown, object evidence) : Exception("电脑批次未完成")
{ internal bool Unknown {get;}=unknown; internal object Evidence {get;}=evidence; }

internal sealed partial class DeviceBridge
{
    private static readonly HashSet<string> ProgramExtensions = new(StringComparer.Ordinal) { "readText", "readTable", "manageWindow", "batch", "waitWindow", "findControl", "waitControl", "replaceTextVerified", "expandRecord", "sceneAction" };

    private static void ValidateProgramStep(string method, JsonElement parameters)
    {
        if (!ProgramExtensions.Contains(method)) { Request(method, parameters); return; }
        var allowed = method switch {
            "sceneAction" => new[]{"appHandle","windowId","proof","action","value"},
            "expandRecord" => new[]{"appHandle","windowId","containerId","rowRole","recordName","position","buttonName"},
            "readText" => new[] {"appHandle","windowId","snapshotId","elementId","maxLength"},
            "readTable" => new[] {"appHandle","windowId","snapshotId","elementId","maxCells"},
            "waitWindow" => new[]{"appHandle","windowId","title","timeoutMs"},
            "findControl" => new[]{"appHandle","windowId","role","name","timeoutMs"},
            "waitControl" => new[]{"appHandle","windowId","snapshotId","elementId","condition","value","timeoutMs"},
            "replaceTextVerified" => new[]{"appHandle","windowId","snapshotId","elementId","text","rollback"},
            "manageWindow" => new[] {"appHandle","windowId","snapshotId","operation","x","y","width","height"},
            _ => throw Reject("INVALID_ARGUMENT")
        };
        if (parameters.ValueKind != JsonValueKind.Object || parameters.EnumerateObject().Any(p => !allowed.Contains(p.Name)) ||
            Text(parameters,"appHandle").Length==0 || Text(parameters,"windowId").Length==0) throw Reject("INVALID_ARGUMENT");
        if (method is "readText" or "readTable" && (Text(parameters,"snapshotId").Length==0 || Text(parameters,"elementId").Length==0)) throw Reject("STALE_SNAPSHOT");
        if(!long.TryParse(Text(parameters,"windowId"),out var numeric)||numeric<=0)throw Reject("INVALID_ARGUMENT");
        if(method=="sceneAction"){
            if(!parameters.TryGetProperty("proof",out var proof)||proof.ValueKind!=JsonValueKind.Object||
                Text(parameters,"action") is not ("invoke" or "select" or "expand" or "collapse" or "setValue")||
                (Text(parameters,"action")=="setValue")!=parameters.TryGetProperty("value",out var value)||
                value.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.String))throw Reject("INVALID_ARGUMENT");
        }
        if(method=="expandRecord"){
            Role(Text(parameters,"rowRole"));
            if(string.IsNullOrWhiteSpace(Text(parameters,"containerId"))||
                parameters.TryGetProperty("position",out var position)==parameters.TryGetProperty("recordName",out _)||
                (position.ValueKind!=JsonValueKind.Undefined ? position.GetInt32()<1 : string.IsNullOrWhiteSpace(Text(parameters,"recordName")))||
                parameters.TryGetProperty("buttonName",out _) && string.IsNullOrWhiteSpace(Text(parameters,"buttonName")))
                throw Reject("INVALID_ARGUMENT");
        }
        if(parameters.TryGetProperty("timeoutMs",out var timeout)&&timeout.GetInt32() is <1 or >10000)throw Reject("INVALID_ARGUMENT");
        if(method=="readText")Limit(parameters,"maxLength",20000,20000);
        if(method=="readTable")Limit(parameters,"maxCells",500,2000);
        if(method=="waitWindow"&&Text(parameters,"title").Length is <1 or >2048)throw Reject("INVALID_ARGUMENT");
        if(method=="findControl"){Role(Text(parameters,"role"));if(!parameters.TryGetProperty("name",out var name)||name.ValueKind!=JsonValueKind.String||name.GetString()!.Length>2048)throw Reject("INVALID_ARGUMENT");}
        if(method is "waitControl" or "replaceTextVerified"&&(Text(parameters,"snapshotId").Length==0||Text(parameters,"elementId").Length==0))throw Reject("STALE_SNAPSHOT");
        if(method=="waitControl"){
            var condition=Text(parameters,"condition");if(!new[]{"read","value","enabled","disabled","focused","gone"}.Contains(condition)
                ||(condition=="value")!=parameters.TryGetProperty("value",out _)||Text(parameters,"value").Length>2048)throw Reject("INVALID_ARGUMENT");
        }
        if(method=="replaceTextVerified"&&(!parameters.TryGetProperty("text",out var text)||text.ValueKind!=JsonValueKind.String||text.GetString()!.Length>10000
            ||parameters.TryGetProperty("rollback",out var rollback)&&rollback.ValueKind is not (JsonValueKind.True or JsonValueKind.False)))throw Reject("INVALID_ARGUMENT");
        if (method=="manageWindow") {
            var operation=Text(parameters,"operation");
            if (!new[]{"move","resize","minimize","maximize","restore","close"}.Contains(operation)) throw Reject("INVALID_ARGUMENT");
            if (operation=="move") { parameters.GetProperty("x").GetInt32(); parameters.GetProperty("y").GetInt32(); }
            if (operation=="resize" && (parameters.GetProperty("width").GetInt32()<1 || parameters.GetProperty("height").GetInt32()<1)) throw Reject("INVALID_ARGUMENT");
        }
    }

    // 批内截图的像素尺寸只有原生执行到该步后才确定。
    private static JsonElement BatchCoordinates(string method, JsonElement fields, JsonElement shot)
    {
        if (method is not ("click" or "mouseMove" or "scroll" or "drag" or "toggleMouse")
            || !fields.TryGetProperty("x",out _) && !fields.TryGetProperty("fromX",out _)) return fields;
        var values=JsonSerializer.Deserialize<Dictionary<string,JsonElement>>(fields.GetRawText())!;
        var relative=Flag(fields,"relative");
        values.Remove("relative");
        if (shot.ValueKind==JsonValueKind.Object) {
            var bounds=shot.GetProperty("bounds");
            foreach(var key in new[]{"x","y","fromX","fromY","toX","toY"}) {
                if(!values.TryGetValue(key,out var raw))continue;
                bool x=key is "x" or "fromX" or "toX";
                double size=bounds.GetProperty(x?"width":"height").GetDouble();
                double limit=relative?1000:shot.GetProperty(x?"pixelWidth":"pixelHeight").GetDouble();
                var point=raw.GetDouble();
                if(size<=0||limit<=0||point<0||point>limit||!relative&&point==limit)throw Reject("INVALID_ARGUMENT");
                values[key]=Json(relative?Math.Min(point*size/limit,size-1):point*size/limit);
            }
        }
        return Json(values);
    }

    private static bool ProducesBinding(JsonElement step)=>Text(step,"method") is "waitWindow" or "findControl"||Text(step,"method")=="waitControl"&&Text(step.GetProperty("params"),"condition")!="gone";
    private static bool IsDefaultFeedbackObservation(string method, JsonElement parameters) =>
        method == "getState" && parameters.GetProperty("maxElements").GetInt32() == 2000 &&
        parameters.GetProperty("maxDepth").GetInt32() == 25 && !Flag(parameters,"showDiff") &&
        !Flag(parameters,"includeMenus") && !Flag(parameters,"details");
    private static JsonElement BindProgramTarget(string method,JsonElement parameters,JsonElement reference){
        var fields=JsonSerializer.Deserialize<Dictionary<string,JsonElement>>(parameters.GetRawText())!;
        if(new[]{"appHandle","windowId","snapshotId","elementId"}.Any(fields.ContainsKey))throw Reject("INVALID_BATCH_REFERENCE");
        var element=new[]{"invoke","setValue","selectText","performAction","listActions","readText","readTable","waitControl","replaceTextVerified"}.Contains(method)
            ||method is "click" or "mouseMove"&&!fields.ContainsKey("x");
        fields["appHandle"]=reference.GetProperty("appHandle");fields["windowId"]=reference.GetProperty("windowId");
        if(element){if(Text(reference,"elementId").Length==0)throw Reject("INVALID_BATCH_REFERENCE");fields["snapshotId"]=reference.GetProperty("snapshotId");fields["elementId"]=reference.GetProperty("elementId");}
        return Json(fields);
    }

    private async Task<object> ProgramExtension(string method, JsonElement parameters, CancellationToken token)
    {
        if (method=="batch") {
            var steps=parameters.GetProperty("steps");
            if (steps.GetArrayLength() is <1 or >32) throw Reject("INVALID_ARGUMENT");
            if(parameters.EnumerateObject().Any(field=>field.Name is not ("steps" or "feedback"))||!parameters.TryGetProperty("feedback",out var feedback)||feedback.ValueKind is not (JsonValueKind.True or JsonValueKind.False))throw Reject("INVALID_ARGUMENT");
            var definitions=steps.EnumerateArray().ToArray();
            for(var index=0;index<definitions.Length;index++){
                var step=definitions[index];var name=Text(step,"method");
                if(step.EnumerateObject().Any(field=>field.Name is not ("method" or "params" or "fromStep"))||name is "batch" or "getApp" or "launchApp" or "inspectWindow" or "getCapabilities" or "listApps" or "findApps" or "getActionSchema" or "activate"||!ProgramMethods.Contains(name)&&!ProgramExtensions.Contains(name))throw Reject("INVALID_ARGUMENT");
                var fields=step.GetProperty("params");
                if(step.TryGetProperty("fromStep",out var from)){
                    var prior=from.GetInt32();if(prior<0||prior>=index||!ProducesBinding(definitions[prior]))throw Reject("INVALID_BATCH_REFERENCE");
                    fields=BindProgramTarget(name,fields,Json(new {appHandle="batch",windowId="1",snapshotId="snapshot",elementId=Text(definitions[prior],"method")=="waitWindow"?null:"element"}));
                }else if(Text(fields,"appHandle") is {Length:>0} handle)state.App(handle);
                ValidateProgramStep(name,BatchCoordinates(name,fields,default));
            }
            var bindings=new Dictionary<int,(JsonElement Reference,WindowIdentity Identity,nint Parent)>();
            var shots=new Dictionary<string,JsonElement>();
            var editsBefore=editValues.Keys.ToHashSet();
            var completed=new List<object>();
            JsonElement last=default, lastObservation=default;
            bool any=false;int detailBudget=4*1024*1024;
            string? feedbackError=null;
            try {
                foreach (var step in steps.EnumerateArray()) {
                    Dispatched=false;nint inheritedParent=0;
                    last=step.GetProperty("params");
                    try {
                        token.ThrowIfCancellationRequested();
                        if(step.TryGetProperty("fromStep",out var from)){
                            if(!bindings.TryGetValue(from.GetInt32(),out var bound))throw Reject("INVALID_BATCH_REFERENCE");
                            var current=WindowIdentity.Read(bound.Identity.Id);
                            if(current.Pid!=bound.Identity.Pid||current.Class!=bound.Identity.Class||current.Path!=bound.Identity.Path||bound.Parent!=0&&RelatedWindow(current.Id,4)!=bound.Parent)throw Reject("WINDOW_CHANGED");
                            inheritedParent=bound.Parent;
                            last=BindProgramTarget(Text(step,"method"),last,bound.Reference);
                        }
                        var frameKey=step.TryGetProperty("fromStep",out var origin)?"step:"+origin.GetInt32():Text(last,"appHandle")+":"+Text(last,"windowId");
                        shots.TryGetValue(frameKey,out var frame);
                        last=BatchCoordinates(Text(step,"method"),last,frame);
                        var reply=Json(await ProgramOperation(Json(new {method=Text(step,"method"),@params=last,parent_window=((long)inheritedParent).ToString(CultureInfo.InvariantCulture)}),token));
                        if(Text(step,"method")=="screenshot")shots[frameKey]=reply.GetProperty("value");
                        any |= Dispatched;
                        if(ProducesBinding(step)){
                            var reference=reply.GetProperty("value");var boundId=checked((nint)long.Parse(Text(reference,"windowId"),CultureInfo.InvariantCulture));
                            var parent=long.TryParse(Text(reference,"parentWindowId"),out var owner)?checked((nint)owner):inheritedParent;
                            bindings.Add(completed.Count,(reference,WindowIdentity.Read(boundId),parent));
                        }
                        var detail=reply.GetProperty("value");
                        lastObservation = IsDefaultFeedbackObservation(Text(step,"method"), last) ? detail : default;
                        var cost=JsonSerializer.SerializeToUtf8Bytes(detail,WireJson.Options).Length;
                        if(cost>detailBudget)detail=Json(new {feedback_unavailable=true,code="BATCH_RESPONSE_BUDGET",message="操作已完成，可选图文详情超过本批回执预算。"});else detailBudget-=cost;
                        completed.Add(new {index=completed.Count,status="succeeded",dispatched=Dispatched,appHandle=Text(last,"appHandle"),windowId=Text(last,"windowId"),result=detail});
                    } catch (Exception error) {
                        var (dispatched, unknown) = FailureOutcome(error, Dispatched);
                        any |= dispatched;
                        var code=error is NativeFailure failure?failure.Code:error is ProgramStepFailure?"TEXT_UNCONFIRMED":"NATIVE_FAILURE";
                        completed.Add(new {index=completed.Count,status=unknown?"unknown":"failed",dispatched,code,result=error is ProgramStepFailure stepFailure?stepFailure.Evidence:null});
                        throw new ProgramBatchFailure(unknown,new {status=unknown?"unknown":completed.Count>1?"partial":"failed",completed_steps=completed,total_steps=steps.GetArrayLength()});
                    }
                }
                object? observation=null;
                if (Flag(parameters,"feedback") && Text(last,"windowId").Length>0) {
                    try {
                        if (lastObservation.ValueKind == JsonValueKind.Undefined) {
                            var observed = Json(await ProgramOperation(Json(new {method="getState",@params=new {appHandle=Text(last,"appHandle"),windowId=Text(last,"windowId"),maxElements=2000,maxDepth=25}}),token));
                            lastObservation = observed.GetProperty("value");
                        }
                        if(JsonSerializer.SerializeToUtf8Bytes(lastObservation,WireJson.Options).Length<=detailBudget)observation=lastObservation;
                        else feedbackError="BATCH_RESPONSE_BUDGET";
                    }
                    catch(Exception error) {feedbackError=error is OperationCanceledException?"FEEDBACK_CANCELLED":"FEEDBACK_UNAVAILABLE";}
                }
                return new {status="succeeded",completed_steps=completed,total_steps=steps.GetArrayLength(),observation,feedback_error=feedbackError};
            } finally { Dispatched=any;foreach(var key in editValues.Keys.Except(editsBefore).ToArray())editValues.Remove(key); }
        }
        ValidateProgramStep(method,parameters);
        if(BusinessMethods.Contains(method))return await ProgramBusiness(method,parameters,token);
        var app=state.App(Text(parameters,"appHandle"));
        var id=checked((nint)long.Parse(Text(parameters,"windowId"),CultureInfo.InvariantCulture));
        var context=executor.Context(config,token);
        var window=Windows.Resolve(app,id,context);
        if(method=="sceneAction"){
            window.RequireControl();
            return await context.Mta.Invoke(()=>SceneAction(id,parameters,token),token);
        }
        if(method=="expandRecord"){
            window.RequireControl();
            return await context.Mta.Invoke(()=>ExpandRecord(id,parameters,token),token);
        }
        if (method=="manageWindow") {
            window.RequireControl();
            if(programParent==0)window.RequireObservation(app,context);
            var fields=JsonSerializer.Deserialize<Dictionary<string,JsonElement>>(parameters.GetRawText())!;
            fields.Remove("appHandle");fields.Remove("snapshotId");
            fields["action"]=fields["operation"];fields.Remove("operation");fields["windowId"]=Json((long)id);
            return ManageWindow(Json(fields),WindowIdentity.Read(id),token);
        }
        state.BeforeDelivery?.Invoke();
        var limit=method=="readText"?Limit(parameters,"maxLength",20000,20000):Limit(parameters,"maxCells",500,2000);
        var snapshot=Text(parameters,"snapshotId");
        var elementId=Text(parameters,"elementId");
        return await context.Mta.Invoke(()=>{
            var element=Accessibility.Element(app,window,snapshot,elementId,context).Element;
            void Check() {
                token.ThrowIfCancellationRequested();DesktopSession.RequireInteractive();
                Accessibility.RequireSnapshot(app,snapshot,id);RequireMember(element,id,elementId);
                if(element.Current.IsPassword)throw Reject("PASSWORD_PROTECTED");
            }
            Check();
            var result=method=="readText"?ReadDocument(element,limit,token):ReadGrid(element,limit,token);
            Check();return result;
        },token);
    }
}
