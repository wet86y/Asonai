// 由 scripts/desktop_contract.py 生成，修改清单后用 --write 同步。
pub const CUA_VERSION: u64 = 8; // 电脑操控协议版本
pub const CUA_CAPABILITY: &str = "desktop_cua_v8"; // 租约能力
pub(crate) const ALLOWED_OPS: &[&str] = &["health", "cua.health", "material.metadata", "windows", "apps", "clipboard", "process", "displays", "cursorPosition", "audio", "notify", "desktop.identity", "desktop.execute", "cua.watch", "cua.visual", "tree", "readText", "readTable"]; // 辅助进程操作
#[cfg(feature = "ssh-device")]
pub(crate) const REMOTE_DEVICE_OPERATIONS: &[&str] = &["audio.record", "audio.record.stop", "execution.run", "execution.cancel", "screen.capture_file", "desktop.material", "window.capture", "observation.control", "file.list", "file.read", "file.stat", "file.sftp.upload", "file.sftp.download", "windows", "apps", "clipboard", "process", "displays", "cursorPosition", "audio", "notify", "desktop.identity", "desktop.execute", "cua.watch", "cua.visual", "tree", "readText", "readTable", "desktop.cancel"]; // 远端任务和信号
#[cfg(feature = "ssh-device")]
pub(crate) const NATIVE_LEASE: &[&str] = &["desktop.execute", "cua.watch", "cua.visual", "tree", "readText", "readTable", "desktop.cancel"]; // 需要原生租约
