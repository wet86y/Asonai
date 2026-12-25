// 仅返回当前目标窗口的实际身份。
using System.Globalization;
using System.Text.Json;
namespace DeepSeek.Cua.Windows;
internal sealed partial class DeviceBridge
{

    private object InspectProgramWindow(JsonElement parameters,CancellationToken token){
        DesktopSession.RequireInteractive();
        var handle=Text(parameters,"appHandle");var app=state.App(handle);var context=executor.Context(config,token);
        var explicitId=Text(parameters,"windowId");
        var window=explicitId.Length>0?Windows.Resolve(app,checked((nint)long.Parse(explicitId,CultureInfo.InvariantCulture)),context):Windows.ShowTarget(app,null,context);
        var identity=WindowIdentity.Read(window.Id);
        return new {generation,value=new {window=identity.Describe()}};
    }
}
