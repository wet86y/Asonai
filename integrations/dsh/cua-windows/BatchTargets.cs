// 批次业务扩展共用的窗口关系及控件类型。
using System.Runtime.InteropServices;
using System.Windows.Automation;

namespace DeepSeek.Cua.Windows;

internal sealed partial class DeviceBridge
{
    [DllImport("user32.dll", EntryPoint = "GetWindow")]
    private static extern nint RelatedWindow(nint window, uint relation);

    private static ControlType Role(string role) =>
        typeof(ControlType).GetField(role)?.GetValue(null) as ControlType ?? throw Reject("INVALID_CONTROL_ROLE");

}
