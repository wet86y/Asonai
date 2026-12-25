//! Device helper（设备桌面辅助进程）：一条有界管道串行处理桌面操作。
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    path::Path,
    process::{Child, ChildStdin, Stdio},
    sync::mpsc::{self, Receiver},
    thread::{self, JoinHandle},
    time::Duration,
};

#[cfg(test)]
#[path = "desktop_batch.rs"]
pub(crate) mod desktop_batch;

#[path = "batch_guard.rs"]
mod batch_guard;
pub use batch_guard::BatchGuard;
pub(crate) use batch_guard::BatchSession;

// 仅在当前设备操作线程内传递原任务取消凭据，不能由请求参数伪造。
thread_local! { static PROGRAM_GUARD: std::cell::RefCell<Option<BatchGuard>> = const { std::cell::RefCell::new(None) }; }
pub(crate) fn program_guard() -> Option<BatchGuard> { PROGRAM_GUARD.with(|slot|slot.borrow().clone()) }
pub(crate) struct ProgramGuardScope(Option<BatchGuard>);
impl ProgramGuardScope {
    pub(crate) fn enter(guard:Option<BatchGuard>) -> Self { Self(PROGRAM_GUARD.with(|slot|slot.replace(guard))) }
}
impl Drop for ProgramGuardScope {
    fn drop(&mut self) { PROGRAM_GUARD.with(|slot|{slot.replace(self.0.take());}); }
}
const MAX_REQUEST: usize = 256 * 1024; // 普通辅助请求最大字节数。
pub const PROGRAM_REQUEST_BYTES: usize = 1024 * 1024; // 电脑程序请求最大字节数。
pub const PROGRAM_RESPONSE_BYTES: usize = 32 * 1024 * 1024; // 电脑程序回执最大字节数。
const MAX_RESPONSE: usize = PROGRAM_RESPONSE_BYTES; // MAX_RESPONSE（回执最大字节数）。
use crate::desktop_contract::ALLOWED_OPS;
// 只允许经发现、授权和复核的应用引用，不暴露原始 launch（启动）或自由命令入口。
#[cfg(windows)]
#[path = "device_cua.rs"]
pub(crate) mod cua;
#[cfg(windows)]
#[path = "device_readiness.rs"]
pub(crate) mod readiness;

/// supports_control_operation（支持受管操作）：不允许通过桌面控制通道调用健康或任意脚本入口。
pub(crate) fn supports_control_operation(operation: &str) -> bool {
    ALLOWED_OPS.contains(&operation) && !matches!(operation, "health" | "cua.health")
}

/// require_interactive_session（检查交互会话）：Session 0（会话零）没有用户桌面。
fn require_interactive_session(session_id: u32) -> Result<(), String> {
    if session_id == 0 {
        Err("当前进程位于 Session 0（会话零），没有可用的交互式桌面。".into())
    } else {
        Ok(())
    }
}

/// DeviceHelper（设备辅助进程）：调用者必须在动作前完成设备授权与观察复核。
pub struct DeviceHelper {
    stopped: bool,
    #[cfg(windows)]
    native: cua::Computer,

}

/// Pipe（私有设备管道）：原生组件占用受管作业。
struct Pipe {
    #[cfg(windows)]
    job: crate::windows::Job, // job（受管作业）：拥有辅助进程及其受管后代。
    child: Child,
    input: Option<ChildStdin>,
    responses: Option<Receiver<Result<Vec<u8>, String>>>,
    reader: Option<JoinHandle<()>>,
    failed: bool,
    native: bool, // 原生管道断开时先通知执行器取消操作并清理输入。
    #[cfg(windows)]
    readiness_handles: Option<[usize; 2]>, // 首个能容纳旁路信息的动作信封携带子进程私有读写句柄。
}

impl DeviceHelper {
    #[cfg(windows)]
    pub(crate) fn readiness(&self) -> Option<readiness::Client> {
        self.native.readiness()
    }

    /// start（启动）：绝对路径必须指向已由程序包校验的原生组件。
    #[cfg(windows)]
    pub fn start(helper: &Path) -> Result<Self, String> {
        use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
        let mut session_id = 0_u32;
        if unsafe { ProcessIdToSessionId(std::process::id(), &mut session_id) } == 0 {
            return Err(format!(
                "无法读取当前 Windows（操作系统）会话编号：{}",
                std::io::Error::last_os_error()
            ));
        }
        require_interactive_session(session_id)?;
        if !helper.is_absolute() {
            return Err("原生桌面组件路径无效".into());
        }
        let metadata=std::fs::symlink_metadata(helper).map_err(|e|format!("缺少原生桌面组件：{e}"))?;
        if crate::workspace::metadata_reparse(&metadata) || !metadata.is_file() {
            return Err("原生桌面组件必须是普通文件。".into());
        }
        let helper=crate::canonical_path(helper)?;
        let native=cua::Computer::new(&helper,session_id);
        if !native.has_installation(){return Err("原生桌面组件路径不属于本安装。".into());}
        Ok(Self {native,stopped:false})
    }
}

impl Pipe {
    #[cfg(windows)]
    fn spawn(mut command: std::process::Command) -> Result<Self, String> {
        use std::os::windows::process::CommandExt;
        let job =
            crate::windows::Job::new().map_err(|error| format!("无法建立设备进程作业：{error}"))?;
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000); // CREATE_NO_WINDOW（不创建控制台窗口）。
        let mut child = job
            .spawn(&mut command)
            .map_err(|error| format!("无法启动设备辅助进程：{error}"))?;
        let input = match child.stdin.take() {
            Some(value) => value,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("设备输入管道不可用".into());
            }
        };
        let mut output = match child.stdout.take() {
            Some(value) => value,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("设备输出管道不可用".into());
            }
        };
        let (sender, receiver) = mpsc::sync_channel(1);
        let reader = thread::spawn(move || loop {
            let mut prefix = [0_u8; 4];
            if output.read_exact(&mut prefix).is_err() {
                let _ = sender.send(Err("设备辅助进程输出已关闭".into()));
                break;
            }
            let length = u32::from_be_bytes(prefix) as usize;
            if length == 0 || length > MAX_RESPONSE {
                let _ = sender.send(Err("设备辅助进程回执长度无效".into()));
                break;
            }
            let mut bytes = vec![0; length];
            if output.read_exact(&mut bytes).is_err() {
                let _ = sender.send(Err("设备辅助进程回执不完整".into()));
                break;
            }
            if sender.send(Ok(bytes)).is_err() {
                break;
            }
        });
        Ok(Self {
            job,
            child,
            input: Some(input),
            responses: Some(receiver),
            reader: Some(reader),
            failed: false,
            native: false,
            readiness_handles: None,
        })
    }
}

impl DeviceHelper {
    /// start（启动）：非 Windows 环境不提供桌面执行器。
    #[cfg(not(windows))]
    pub fn start(_helper: &Path) -> Result<Self, String> {
        Err("设备辅助进程仅支持 Windows".into())
    }

    /// call（请求）：超时或管道异常后结束辅助进程，调用方须将已派发动作标记为未知。
    pub fn call(
        &mut self,
        request_id: &str,
        operation: &str,
        arguments: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.call_guarded(request_id, operation, arguments, timeout, None)
    }

    /// call_guarded（可中止的桌面调用）：原任务仍是唯一结算依据。
    pub fn call_guarded(
        &mut self, request_id: &str, operation: &str, arguments: &Value, timeout: Duration,
        guard: Option<&BatchGuard>,
    ) -> Result<Value, String> {
        self.call_routed(request_id, operation, arguments, timeout, guard)
    }

    pub(crate) fn call_routed(
        &mut self, request_id:&str, operation:&str, arguments:&Value, timeout:Duration,
        guard:Option<&BatchGuard>,
    ) -> Result<Value,String> {
        let _program_guard = ProgramGuardScope::enter(if operation=="desktop.execute" {guard.cloned()} else {None});
        if program_guard().is_some_and(|g|g.stopped()) {
            return Ok(serde_json::json!({"protocol_version":1,"request_id":request_id,"ok":false,
                "outcome_unknown":false,"error":crate::device_privilege::cancelled_program(arguments,"原电脑程序调用已取消，未派发。")}));
        }
        if self.stopped {
            return Err("设备辅助进程已失效".into());
        }
        if request_id.is_empty()
            || request_id.len() > 128
            || !request_id.bytes().enumerate().all(|(index, byte)| {
                byte.is_ascii_alphanumeric()
                    || (index > 0 && matches!(byte, b'.' | b'_' | b':' | b'-'))
            })
            || !ALLOWED_OPS.contains(&operation)
            || timeout.is_zero()
            || timeout > Duration::from_secs(600)
        {
            return Err("设备请求编号、操作或超时无效".into());
        }
        #[cfg(windows)]
        if operation == "desktop.identity" {
            if !arguments.as_object().is_some_and(|fields| fields.is_empty()) {
                return Err("桌面身份查询不接受参数。".into());
            }
            return Ok(json!({"protocol_version":1,"request_id":request_id,"ok":true,
                "result":{"fields":{}}}));
        }
        #[cfg(windows)]
        if operation == "audio"
            || operation == "material.metadata" && arguments["section"] == "audio_outputs"
        {
            let result = if operation == "audio" {
                crate::device_audio::outputs::execute(arguments)
            } else {
                crate::device_audio::outputs::material()
            };
            return Ok(match result {
                Ok(value) => {
                    json!({"protocol_version": 1, "request_id": request_id, "ok": true, "result": value})
                }
                Err(error) => {
                    json!({"protocol_version": 1, "request_id": request_id, "ok": false, "error": error})
                }
            });
        }
        #[cfg(all(windows, feature = "ssh-device"))]
        if matches!(operation, "displays" | "cursorPosition") {
            let result = crate::native_screen::desktop_info(operation)?;
            return Ok(
                json!({"protocol_version": 1, "request_id":request_id, "ok":true, "result":result}),
            );
        }
        #[cfg(windows)]
        if let Some(reply) =
            self.native
                .route(request_id, operation, arguments, timeout)
        {
            return reply;
        }
        Err("原生设备操作不可用，禁止脚本回退。".into())
    }

    /// stop（停止）：先释放原生输入与操作引用，再关闭管道。
    pub fn stop(&mut self) {
        #[cfg(windows)]
        self.native.stop();

        self.stopped = true;
    }

    #[cfg(windows)]
    pub(crate) fn stop_native(&mut self) { self.native.stop(); }
}

impl Pipe {
    fn exchange(
        &mut self,
        request_id: &str,
        operation: &str,
        arguments: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        if self.failed || timeout.is_zero() {
            return Err("设备请求尚未派发，执行器已失效或等待时间已用完。".into());
        }
        let envelope = json!({"protocol_version": 1, "request_id": request_id,
            "op": operation, "args": arguments});
        let request = serde_json::to_vec(&envelope).map_err(|_| "设备请求无法编码".to_owned())?;
        let limit = if operation == "desktop.execute" { PROGRAM_REQUEST_BYTES } else { MAX_REQUEST };
        if request.is_empty() || request.len() > limit {
            return Err("设备请求超过大小限制".into());
        }
        #[cfg(windows)]
        let request = if let Some(handles) = self.readiness_handles {
            let mut initial = envelope;
            initial["readiness_pipe"] = json!(handles);
            // 超大首帧优先派发原操作，等下一帧再交付旁路句柄。
            match serde_json::to_vec(&initial) {
                Ok(bytes) if bytes.len() <= limit => {
                    self.readiness_handles = None;
                    bytes
                }
                _ => request,
            }
        } else {
            request
        };
        let sent = self
            .input
            .as_mut()
            .ok_or("设备输入管道已关闭")
            .and_then(|input| {
                input
                    .write_all(&(request.len() as u32).to_be_bytes())
                    .and_then(|_| input.write_all(&request))
                    .and_then(|_| input.flush())
                    .map_err(|_| "设备请求写入失败")
            });
        if sent.is_err() {
            self.abort_exchange();
            return Err("设备请求结果未知：输入管道失效".into());
        }
        let began = std::time::Instant::now();
        loop {
            let guard=program_guard();
            if guard.as_ref().is_some_and(|g|g.stopped()) {
                self.graceful_stop();
                return Err("电脑程序已取消，原任务结果须按编号核查。".into());
            }
            let remaining=timeout.saturating_sub(began.elapsed());
            let interval=if guard.is_some(){remaining.min(Duration::from_millis(50))}else{remaining};
            let bytes = match self
                .responses
                .as_ref()
                .ok_or("设备输出管道已关闭")?
                .recv_timeout(interval)
            {
                Ok(Ok(value)) => value,
                Err(mpsc::RecvTimeoutError::Timeout) if began.elapsed()<timeout => continue,
                _ => {
                    self.abort_exchange();
                    return Err("设备请求结果未知：回执超时或管道失效".into());
                }
            };
            let response: Value = match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(_) => {
                    self.abort_exchange();
                    return Err("设备请求结果未知：回执无效".into());
                }
            };
            #[cfg(windows)]
            if self.native && response["request_id"] == request_id && response["protocol_version"] == 1 && response["preview_target"].is_object() {
                crate::device_helper::preview_event(request_id, response["preview_target"].clone());
                continue;
            }
            if response.get("protocol_version").and_then(Value::as_u64) != Some(1)
                || response.get("request_id").and_then(Value::as_str) != Some(request_id)
                || response.get("ok").and_then(Value::as_bool).is_none()
            {
                self.abort_exchange();
                return Err("设备请求结果未知：回执与请求不匹配".into());
            }
            return Ok(response)
        }
    }

    fn abort_exchange(&mut self) {
        #[cfg(windows)]
        if self.native {
            self.graceful_stop();
            return;
        }
        self.stop();
    }

    /// graceful_stop（退出前清理）：给官方执行器释放输入及注销事件的机会，超时则由受管作业回收。
    #[cfg(windows)]
    fn graceful_stop(&mut self) {
        self.input.take();
        let start = std::time::Instant::now();
        while !self.failed && start.elapsed() < Duration::from_millis(1000) {
            if !matches!(self.child.try_wait(), Ok(None)) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        self.stop();
    }

    /// stop（停止）：关闭输入、结束进程并回收管道读取线程。
    pub fn stop(&mut self) {
        if self.failed {
            return;
        }
        self.failed = true;
        self.input.take();
        self.responses.take(); // 解除有界通道的发送阻塞。
        #[cfg(windows)]
        self.job.terminate(); // 确保后代不再持有管道，避免停止时读取线程悬挂。
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

impl Drop for Pipe {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn managed_helper_reuses_pipe_and_rejects_unscoped_powershell() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(3)
            .unwrap();
        let helper = root.join(".local/build/tools/dsh-cua/win-x64/dsh-cua-windows.exe");
        let mut child = DeviceHelper::start(&helper).unwrap();
        let health = child
            .call("health-1", "health", &json!({}), Duration::from_secs(30))
            .unwrap();
        assert_eq!(health["ok"], true);
        assert!(child
            .call(
                "bad",
                "powershell",
                &json!({"script": "exit 99"}),
                Duration::from_secs(1)
            )
            .is_err());
        assert!(child
            .call("launch", "launch", &json!({}), Duration::from_secs(1))
            .is_err());
        assert_eq!(
            child
                .call("health-2", "health", &json!({}), Duration::from_secs(3))
                .unwrap()["ok"],
            true
        );
        child.stop();
    }

    fn nonresponding_pipe() -> Pipe {
        let mut command=std::process::Command::new("cmd.exe");
        command.args(["/d","/c","more >nul"]);
        Pipe::spawn(command).unwrap()
    }

    #[test]
    fn zero_budget_has_no_dispatch() {
        let mut pipe=nonresponding_pipe();
        let error=pipe.exchange("health","health",&json!({}),Duration::ZERO).unwrap_err();
        assert!(error.contains("未派发"));
        assert!(!pipe.failed);
    }

    #[test]
    fn timeout_closes_helper_and_does_not_retry() {
        let mut pipe=nonresponding_pipe();
        let error=pipe.exchange("health","health",&json!({}),Duration::from_millis(20)).unwrap_err();
        assert!(error.contains("结果未知"));
        assert!(pipe.failed);
        assert!(pipe.exchange("health","health",&json!({}),Duration::from_secs(1)).is_err());
    }

}

#[cfg(test)]
mod session_tests {
    use super::{require_interactive_session, supports_control_operation};

    #[test]
    fn native_health_is_internal_and_application_launch_is_scoped() {
        for op in ["health", "cua.health", "launch", "cua.run", "powershell", "cua.control", "cua.apps", "cua.launch", "desktop.batch", "click", "type", "key", "windowControl"] {
            assert!(!supports_control_operation(op));
        }
        for op in ["cua.visual", "cua.watch", "desktop.execute"] {
            assert!(supports_control_operation(op));
        }
    }

    #[test]
    fn session_zero_is_rejected_and_user_sessions_are_allowed() {
        let error = require_interactive_session(0).unwrap_err();
        assert!(error.contains("交互式桌面"));
        assert!(require_interactive_session(1).is_ok());
    }
}

// 派发通知仅在当前控制实例的调用线程内有效，普通请求不提供订阅入口。
#[cfg(windows)]
thread_local! {
    pub(crate) static PREVIEW_FORWARD: std::cell::RefCell<Option<tokio::sync::mpsc::UnboundedSender<Value>>> = const {std::cell::RefCell::new(None)};
    pub(crate) static PREVIEW_OWNER: std::cell::RefCell<Option<(crate::device_privilege::Owner,String)>> = const {std::cell::RefCell::new(None)};
}
#[cfg(windows)]
pub fn preview_events() -> &'static tokio::sync::broadcast::Sender<(crate::device_privilege::Owner,String,Value)> {
    static BUS: std::sync::OnceLock<tokio::sync::broadcast::Sender<(crate::device_privilege::Owner,String,Value)>> = std::sync::OnceLock::new();
    BUS.get_or_init(||tokio::sync::broadcast::channel(32).0)
}
#[cfg(windows)]
pub(crate) fn preview_event(_step:&str, target:Value) {
    PREVIEW_FORWARD.with_borrow(|forward| if let Some(channel)=forward {
        let _=channel.send(target.clone());
    });
    PREVIEW_OWNER.with_borrow(|owner| if let Some((scope,task))=owner {
        let _=preview_events().send((*scope,task.clone(),target));
    });
}
