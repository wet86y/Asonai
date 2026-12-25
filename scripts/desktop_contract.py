"""桌面合同唯一清单。默认核对，--write（写入）同步三端常量，不在运行时读取外部配置。"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = 8  # 电脑控制协议版本
APPS = ("desktop.execute",)  # 应用发现和启动
NATIVE = APPS + ("cua.watch", "cua.visual", "tree", "readText", "readTable")  # 需要原生租约
SIGNALS = ("desktop.cancel",)  # 已领批次的内部取消信号
SHARED = ("windows", "apps", "clipboard", "process", "displays", "cursorPosition", "audio", "notify", "desktop.identity")  # 通用辅助操作及桌面进程身份查询
LOCAL = ("health", "cua.health", "material.metadata")  # 仅本地辅助进程
REMOTE = ("audio.record", "audio.record.stop", "execution.run", "execution.cancel",
          "screen.capture_file", "desktop.material", "window.capture", "observation.control",
          "file.list", "file.read", "file.stat", "file.sftp.upload", "file.sftp.download")  # 远端独立通道

# 角色只声明可安装的工具，实际授权仍绑定注册对象和委派范围。
ROOT_ONLY = ("execution_context", "device_materials", "screen_companion", "record_observation_point",
             "device_application", "device_control", "device_clipboard", "device_process", "device_audio", "device_notify",
             "device_permission")  # 设备身份查询
QUERIES = ("device_observe", "device_observation_read", "device_file", "device_task_query")  # 根、调研与核查代理
HISTORY = ("recall_observation",)  # 根和受托观察代理各自的历史查询
OBSERVER = ("observation_capture",)  # 观察代理独立入口


def outputs():
    header = "由 scripts/desktop_contract.py 生成，修改清单后用 --write 同步。"
    capability = f"desktop_cua_v{VERSION}"
    def array(names):
        return json.dumps(names)
    yield "voice_terminal/devices/desktop_contract.py", f"""# {header}
CUA_VERSION = {VERSION}  # 电脑操控协议版本
CUA_CAPABILITY = "{capability}"  # 租约能力
CUA_OPERATIONS = frozenset({array(APPS)})  # 应用操作
NATIVE_DEVICE_OPERATIONS = frozenset({array(NATIVE)})  # 需要原生租约的设备任务
"""
    yield "apps/desktop/common/src/desktop_contract.rs", f"""// {header}
pub const CUA_VERSION: u64 = {VERSION}; // 电脑操控协议版本
pub const CUA_CAPABILITY: &str = "{capability}"; // 租约能力
pub(crate) const ALLOWED_OPS: &[&str] = &{array(LOCAL + SHARED + NATIVE)}; // 辅助进程操作
#[cfg(feature = "ssh-device")]
pub(crate) const REMOTE_DEVICE_OPERATIONS: &[&str] = &{array(REMOTE + SHARED + NATIVE + SIGNALS)}; // 远端任务和信号
#[cfg(feature = "ssh-device")]
pub(crate) const NATIVE_LEASE: &[&str] = &{array(NATIVE + SIGNALS)}; // 需要原生租约
"""
    yield "integrations/dsh/voice-terminal/src/shared/desktop-contract.ts", f"""// {header}
export const nativeCapability = '{capability}' // 租约能力
export const rootDeviceTools = {array(ROOT_ONLY + HISTORY)} as const // 根业务入口
export const deviceQueries: ReadonlySet<string> = new Set({array(QUERIES)}) // 委派只读查询
export const observerTools = {json.dumps({name:name for name in OBSERVER + HISTORY})} as const // 受托观察入口
"""


if __name__ == "__main__":
    for name, content in outputs():
        path = ROOT / name
        if sys.argv[1:] == ["--write"]:
            path.write_text(content, encoding="utf8", newline="\n")
        elif not path.exists() or path.read_text(encoding="utf8") != content:
            sys.exit(f"{name} 与桌面清单不一致，请运行 scripts/desktop_contract.py --write")
