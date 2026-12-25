//! 工作台与悬浮模式共享的原生框选。输入线程处理键鼠和四角；图像在后台准备。
mod material;
mod text_capture;
#[cfg(test)]
mod input_test;
use crate::Desktop;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    ptr::{null, null_mut},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
};
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, Semaphore};
use voice_desktop_common::capture_indicator::render::{
    display, win, Bounds, Corners, Display, Pose, Target,
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{GetStockObject, MonitorFromPoint, BLACK_BRUSH, MONITOR_DEFAULTTONEAREST},
    System::LibraryLoader::GetModuleHandleW,
    UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

pub const DEFAULT_HOTKEY: &str = "Ctrl, Ctrl";
#[cfg(test)]
const HOTKEY_ID: i32 = 0x5253;
const CANCEL: u32 = WM_APP + 41;
const SEQUENCE_RELEASE: u32 = WM_APP + 42;
const MOUSE_RELEASE_GRACE_MS: u32 = 30; // 等待正常抬起消息，丢失时按首次采样的坐标封定。
const EVENT: &str = "voice-terminal:region-selection";
const ERROR: &str = "voice-terminal:floating-error";
type Point = [i32; 2];
type Rect = [i32; 4];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RemoteTarget {
    host_id: String, // host_id（冻结的配对服务端身份）。
    device_id: String, // device_id（框选来源设备）。
    core_session_id: String, // core_session_id（固定核心运行编号，防止同代次跨主机上传）。
    connection_generation: u64, // connection_generation（认证连接代次）。
    executor_generation: u64, // executor_generation（设备执行器代次）。
}

pub(super) fn remote_target(desktop: &Desktop) -> Result<Option<RemoteTarget>, String> {
    use voice_desktop_common::device_config::{load_from_root, LoadResult, RunMode};
    let context = desktop.context().ok_or("本机工作区尚未就绪")?;
    let config = match load_from_root(&context.data) {
        LoadResult::Valid(config) if config.mode == RunMode::Remote => config,
        LoadResult::Invalid(error) => return Err(error),
        _ => return Ok(None),
    };
    let host_id = config.host.as_ref().and_then(|host| host.host_id.clone()).ok_or("框选缺少配对服务端身份")?;
    let channel = desktop.remote_task_channel.lock().map_err(|_| "远端框选通道状态不可用")?;
    let channel = channel.as_ref().filter(|channel| channel.running.load(Ordering::Acquire)
        && channel.device_id == config.device_id).ok_or("远端框选需要就绪的设备任务及文件通道")?;
    Ok(Some(RemoteTarget { host_id, device_id: config.device_id,
        core_session_id: channel.core_session_id.clone(),
        connection_generation: channel.connection_generation, executor_generation: channel.executor_generation }))
}

async fn upload_selection(desktop: &Arc<Desktop>, target: &RemoteTarget, id: &str,
    conversation: &str, generation: u64, packet: &Value, alive: &AtomicBool) -> Result<Value, String> {
    let ensure = || -> Result<(), String> {
        if !alive.load(Ordering::Acquire) || remote_target(desktop)?.as_ref() != Some(target) {
            return Err("框选所属设备、连接或窗口代次已变化。".into());
        }
        Ok(())
    };
    ensure()?;
    let bytes = material::encode(id, conversation, generation, packet)?;
    let size = bytes.len() as u64;
    if size == 0 || size > 16 * 1024 * 1024 { return Err("本次框选图片超过材料容量。".into()); }
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let request_id: String = rand::random::<[u8;16]>().iter().map(|byte| format!("{byte:02x}")).collect();
    let prepared = crate::remote_core_management_request(desktop, &target.host_id, &request_id,
        target.connection_generation, &target.core_session_id, target.executor_generation, "screen.selection.prepare",
        json!({"id":id,"generation":generation,"conversation_id":conversation,"expected_bytes":size})).await?;
    ensure()?;
    let transfer_id = prepared["transfer_id"].as_str().filter(|value|
        voice_desktop_common::device_management_contract::valid_request_id(value)).ok_or("服务端框选文件票据无效")?;
    let parent = format!("region-selection:{id}");
    if prepared["device_id"] != target.device_id || prepared["connection_generation"] != target.connection_generation
        || prepared["executor_generation"] != target.executor_generation || prepared["parent_request_id"] != parent
        || prepared["expected_bytes"] != size { return Err("服务端框选票据与原设备、代次或容量不匹配。".into()); }
    let receipt = desktop.ssh_device.device_file_upload_bytes_for_core(bytes, transfer_id, &parent,
        target.connection_generation, target.executor_generation, &target.core_session_id, std::time::Duration::from_secs(45)).await?;
    ensure()?;
    if receipt.path != format!("transfer:{transfer_id}") || receipt.bytes != size || receipt.sha256 != digest {
        return Err("远端框选文件的长度或内容摘要不匹配。".into());
    }
    Ok(json!({"transfer_id":transfer_id,"parent_request_id":parent,"bytes":size,"sha256":digest}))
}

mod hotkey;
pub use hotkey::Hotkey;
use hotkey::{KeyEdge, KeyboardRegistration, SequenceMatcher};

pub fn configured(path: &Path) -> Result<String, String> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| "框选快捷键配置无效")?;
            if value["double_press"] != true { return Ok(DEFAULT_HOTKEY.into()); }
            let key = value["hotkey"]
                .as_str()
                .ok_or("缺少 hotkey（框选快捷键）")?;
            Hotkey::double(key)?;
            Ok(key.to_string())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(DEFAULT_HOTKEY.into()),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Default)]
struct Gesture {
    start: Option<Point>,
    rect: Option<Rect>,
}
impl Gesture {
    fn begin(&mut self, point: Point) {
        self.start = Some(point);
        self.rect = None;
    }
    fn drag(&mut self, point: Point, bounds: Bounds) {
        let Some([ax, ay]) = self.start else { return };
        let x = point[0].clamp(bounds.0, bounds.2);
        let y = point[1].clamp(bounds.1, bounds.3);
        self.rect = (ax != x && ay != y).then_some([ax.min(x), ay.min(y), ax.max(x), ay.max(y)]);
    }
    fn finish(&mut self, point: Point, bounds: Bounds) -> Option<Rect> {
        self.start?;
        self.drag(point, bounds);
        self.start = None;
        self.rect
    }
}

type Candidate = oneshot::Receiver<Result<Value, String>>;

// CaptureHandler（选区采集与交付接口）：实屏回归复用正式输入循环，仅替换应用事件接收端。
trait CaptureHandler {
    fn pictures(&self) -> bool { true }
    fn begin(&self) {}
    fn resume_voice(&self) {}
    fn voice_only(&self, _failed: bool) {}
    fn cancel(&self) {}
    fn text(&self, _target: text_capture::Target) {}
    fn is_alive(&self) -> bool;
    fn progress(&self) -> &Progress;
    fn candidate(&self, monitor: &Display, rect: Rect, original: usize, overlay: usize) -> Candidate;
    fn submit(&self, candidate: Candidate);
    fn input_error(&self, error: String);
}

pub struct Binding {
    pub generation: u64,
    pub conversation: String,
    pub pictures: bool,
    pub max_edge: i32,
    pub(super) target: Option<RemoteTarget>, // target（绑定时冻结的远端目标）；本机使用共享内存。
    hwnd: usize,
    alive: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
    sequence: bool, // sequence（是否持有原始键盘序列注册）。
    progress: Arc<Progress>, // progress（只记录阶段计数，不记录按键内容或画面）。
}

#[derive(Default)]
struct Progress {
    input_events: AtomicU64, // input_events（收到的原始键盘事件数）。
    activations: AtomicU64, // activations（成功显示框选遮罩次数）。
    submissions: AtomicU64, // submissions（松键后提交选区次数）。
    visible: AtomicBool, // visible（框选遮罩当前是否显示）。
    error: Mutex<Option<String>>, // error（最近原生输入或遮罩错误）。
    close_reason: Mutex<Option<&'static str>>, // close_reason（最近一次选取结束原因）。
    release_samples: AtomicU64, // release_samples（首次采样发现鼠标已松开的次数）。
}
impl Drop for Binding {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        unsafe {
            PostMessageW(self.hwnd as HWND, WM_CLOSE, 0, 0);
        }
        if let Some(worker) = self.thread.take() {
            let _ = worker.join();
        }
    }
}

struct Capture {
    pictures: bool,
    resolve_upload: bool, // resolve_upload（注册时图片通道未就绪，提交时复核）
    app: AppHandle,
    desktop: Arc<Desktop>,
    generation: u64,
    conversation: String,
    exclude: Vec<usize>,
    max_edge: i32,
    alive: Arc<AtomicBool>,
    target: Option<RemoteTarget>,
    focus_snapshot: std::cell::RefCell<Arc<OnceLock<Vec<i32>>>>, // 按下时的虚拟控件编号。
    text_scope: tokio::sync::watch::Sender<()>, // text_scope（绑定销毁时通知所有未完成取文）。
    copy_key: u16, // copy_key（兼容复制使用的主键）
    gesture_id: std::cell::RefCell<Option<String>>,
    last_submission: std::cell::RefCell<Option<oneshot::Receiver<()>>>,
    progress: Arc<Progress>,
}
impl Capture {
    fn input_error(&self, error: String) {
        *self.progress.error.lock().unwrap() = Some(error.clone());
        let _ = self.app.emit_to("main", ERROR, error);
    }
    fn candidate(
        &self,
        monitor: &Display,
        rect: Rect,
        original: usize,
        overlay: usize,
    ) -> Candidate {
        let (mut reply, receive) = oneshot::channel();
        let bounds = monitor.bounds;
        let id = monitor.id.clone();
        let desktop = self.desktop.clone();
        let exclude = self.exclude.clone();
        let edge = self.max_edge;
        let alive = self.alive.clone();
        // 两个工作位置允许重画赶上上一份编码。已撤销候选在排队阶段就释放资源。
        static GATE: OnceLock<Arc<Semaphore>> = OnceLock::new();
        let gate = GATE.get_or_init(|| Arc::new(Semaphore::new(2))).clone();
        tauri::async_runtime::spawn(async move {
            let permit = tokio::select! {
                _ = reply.closed() => return,
                result = gate.acquire_owned() => match result { Ok(permit) => permit, Err(_) => return },
            };
            if reply.is_closed() || !alive.load(Ordering::Acquire) {
                return;
            }
            tauri::async_runtime::spawn_blocking(move || {
                let _permit = permit;
                if reply.is_closed() || !alive.load(Ordering::Acquire) {
                    return;
                }
                let foreground = unsafe { GetForegroundWindow() } as usize;
                if (foreground != original && foreground != overlay)
                    || unsafe { IsIconic(original as HWND) } != 0
                {
                    let _ = reply.send(Err("取图前目标应用已切换，请重新框选。".into()));
                    return;
                }
                let result = voice_desktop_common::native_screen::capture_selection(
                    &desktop.screen_capture,
                    &exclude,
                    &id,
                    [bounds.0, bounds.1, bounds.2, bounds.3],
                    rect,
                    edge,
                );
                let _ = reply.send(result);
            })
            .await
            .ok();
        });
        receive
    }
    fn submit(&self, candidate: Candidate) {
        // 先结束本次语音。排队、连接或编码失败都仅撤销图片。
        let Some(id) = self.gesture_id.take() else { return };
        let event = |stage: &str| {
            let mut payload = json!({"id":id,"stage":stage,"generation":self.generation,
                                     "conversation_id":self.conversation});
            if stage == "release" {
                payload["device_time_us"] = json!(voice_desktop_common::wasapi_capture::monotonic_device_time_us().ok());
            }
            self.app.emit_to("main", EVENT, payload)
        };
        if event("release").is_err() {
            self.input_error("主动输入松键通知未送达。".into());
            return;
        }
        // 许可覆盖编码结果排队与上传全过程，慢速远端不能积压无界屏幕图片。
        static SUBMISSIONS: OnceLock<Arc<Semaphore>> = OnceLock::new();
        let Ok(pending) = SUBMISSIONS.get_or_init(|| Arc::new(Semaphore::new(4))).clone().try_acquire_owned() else {
            let _ = event("abort");
            return;
        };
        self.progress.submissions.fetch_add(1, Ordering::Relaxed);
        let generation = self.generation;
        let conversation = self.conversation.clone();
        let app = self.app.clone();
        let alive = self.alive.clone();
        let desktop = self.desktop.clone();
        let target = if self.resolve_upload {
            match remote_target(&self.desktop) {
                Ok(Some(target)) => Some(target),
                _ => { let _ = event("abort"); return; }
            }
        } else { self.target.clone() };
        let (published, following) = oneshot::channel();
        let previous = self.last_submission.replace(Some(following));
        tauri::async_runtime::spawn(async move {
            let _pending = pending;
            let result = candidate
                .await
                .unwrap_or_else(|_| Err("框选采集已中断。".into()));
            // 多次松键可以并行取图，但提交到同一语音连接的顺序固定为用户操作顺序。
            if let Some(previous) = previous {
                let _ = previous.await;
            }
            if !alive.load(Ordering::Acquire) {
                let _ = app.emit_to("main", EVENT, json!({"stage":"abort","id":id,
                    "generation":generation,"conversation_id":conversation}));
                return;
            }
            if let Some(target) = target {
                let transfer = match result {
                    Ok(packet) => upload_selection(&desktop, &target, &id, &conversation, generation, &packet, &alive).await,
                    Err(error) => Err(error),
                };
                if !alive.load(Ordering::Acquire) {
                    let _ = app.emit_to("main", EVENT, json!({"stage":"abort","id":id,
                        "generation":generation,"conversation_id":conversation}));
                } else {
                    match transfer {
                        Ok(ticket) => { let _ = app.emit_to("main", EVENT, json!({"stage":"images","id":id,
                            "generation":generation,"conversation_id":conversation,"material":ticket})); }
                        Err(_) => {
                            let _ = app.emit_to("main", EVENT, json!({"stage":"abort","id":id,
                                "generation":generation,"conversation_id":conversation}));
                        }
                    }
                }
                drop(published);
                return;
            }
            static TRANSFERS: OnceLock<Arc<Semaphore>> = OnceLock::new();
            let result = tauri::async_runtime::spawn_blocking(move || {
                let mut published = Some(published);
                let transfer = || -> Result<(), String> {
                    let packet = result?;
                    let _slot = TRANSFERS
                        .get_or_init(|| Arc::new(Semaphore::new(8)))
                        .clone()
                        .try_acquire_owned()
                        .map_err(|_| "已有多份框选正等候核心接收。".to_string())?;
                    let material =
                        material::Material::create(&id, &conversation, generation, packet)?;
                    if !alive.load(Ordering::Acquire) {
                        return Err("原绑定已结束".into());
                    }
                    app.emit_to("main", EVENT, json!({"stage":"images","id":id,
                        "generation":generation,"conversation_id":conversation,"material":material.ticket}))
                        .map_err(|e|e.to_string())?;
                    drop(published.take());
                    material.wait(&alive);
                    Ok(())
                };
                if transfer().is_err() {
                    let _ = app.emit_to(
                        "main",
                        EVENT,
                        json!({"stage":"abort","id":id,
                        "generation":generation,"conversation_id":conversation}),
                    );
                }
            });
            let _ = result.await;
        });
    }
}

impl CaptureHandler for Capture {
    fn pictures(&self) -> bool { self.pictures }
    fn resume_voice(&self) {
        if let Some(id) = self.gesture_id.take() {
            let _ = self.app.emit_to("main", "voice-terminal:text-selection",
                json!({"id":id,"stage":"resume","conversation_id":self.conversation,"generation":self.generation}));
        }
    }
    fn voice_only(&self, failed: bool) {
        let Some(id) = self.gesture_id.take() else { return };
        let mut row = json!({"id": id, "generation": self.generation,
                             "conversation_id": self.conversation, "stage":"release"});
        row["device_time_us"] = json!(voice_desktop_common::wasapi_capture::monotonic_device_time_us().ok());
        let _ = self.app.emit_to("main", "voice-terminal:text-selection", &row);
        row.as_object_mut().unwrap().remove("device_time_us");
        row["stage"] = json!(if failed { "abort" } else { "position" });
        let _ = self.app.emit_to("main", "voice-terminal:text-selection", row);
    }
    fn begin(&self) {
        self.cancel();
        let id = voice_desktop_common::workspace::new_id();
        if self.app.emit_to("main", "voice-terminal:text-selection",
            json!({"id":id,"stage":"begin","device_time_us":voice_desktop_common::wasapi_capture::monotonic_device_time_us().ok(),"conversation_id":self.conversation,"generation":self.generation})).is_ok() {
            self.gesture_id.replace(Some(id));
            text_capture::probe(self);
        }
    }
    fn cancel(&self) {
        if let Some(id) = self.gesture_id.take() {
            let _ = self.app.emit_to("main", "voice-terminal:text-selection",
                json!({"id":id,"stage":"cancel","conversation_id":self.conversation,"generation":self.generation}));
        }
    }
    fn text(&self, target: text_capture::Target) {
        text_capture::submit(self, target)
    }
    fn is_alive(&self) -> bool { self.alive.load(Ordering::Acquire) }
    fn progress(&self) -> &Progress { &self.progress }
    fn candidate(&self, monitor: &Display, rect: Rect, original: usize, overlay: usize) -> Candidate {
        Capture::candidate(self, monitor, rect, original, overlay)
    }
    fn submit(&self, candidate: Candidate) { Capture::submit(self, candidate) }
    fn input_error(&self, error: String) { Capture::input_error(self, error) }
}

impl Binding {
    pub fn is_running(&self) -> bool {
        self.alive.load(Ordering::Acquire)
            && self.thread.as_ref().is_some_and(|worker| !worker.is_finished())
            && (!self.sequence || hotkey::keyboard_target().ok().flatten()
                .is_some_and(|device| device.hwndTarget == self.hwnd as HWND))
    }
    pub fn status(&self) -> Value {
        json!({"registered":self.is_running(),"generation":self.generation,
            "conversation":self.conversation,"visible":self.progress.visible.load(Ordering::Acquire),
            "input_events":self.progress.input_events.load(Ordering::Relaxed),
            "activations":self.progress.activations.load(Ordering::Relaxed),
            "submissions":self.progress.submissions.load(Ordering::Relaxed),
            "error":self.progress.error.lock().unwrap().clone(),
            "close_reason":*self.progress.close_reason.lock().unwrap(),
            "release_samples":self.progress.release_samples.load(Ordering::Relaxed),
            "fields":{"registered":"原生输入线程及键盘注册仍有效","generation":"本机窗口交互代次",
                "conversation":"绑定会话编号","visible":"框选遮罩正在显示","input_events":"收到的原始键盘事件数",
                "activations":"成功显示遮罩次数","submissions":"松键后提交选区次数","error":"最近原生错误",
                "close_reason":"最近一次选取结束原因","release_samples":"首次采样发现鼠标已松开的次数"}})
    }
    pub fn start(
        app: AppHandle,
        desktop: Arc<Desktop>,
        generation: u64,
        conversation: String,
        max_edge: i32,
        pictures: bool,
        hotkey: Hotkey,
        exclude: Vec<usize>,
    ) -> Result<Self, String> {
        // 远程文件通道只影响截图，不妨碍原生文字热键注册。
        let remote = remote_target(&desktop);
        let resolve_upload = remote.is_err();
        let target = remote.ok().flatten();
        let alive = Arc::new(AtomicBool::new(true));
        let progress = Arc::new(Progress::default());
        let sequence = hotkey.is_sequence();
        let capture = Capture {
            pictures,
            resolve_upload,
            app,
            desktop,
            generation,
            conversation: conversation.clone(),
            max_edge,
            exclude,
            alive: alive.clone(),
            target: target.clone(),
            focus_snapshot: Default::default(),
            text_scope: tokio::sync::watch::channel(()).0,
            copy_key: hotkey.copy_key(),
            gesture_id: Default::default(),
            last_submission: Default::default(),
            progress: progress.clone(),
        };
        let (ready, started) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("floating-region-input".into())
            .spawn(move || {
                let result = InputWindow::new(&hotkey);
                match result {
                    Ok(window) => {
                        if ready.send(Ok(window.0 as usize)).is_ok() {
                            window.run(&hotkey, &capture);
                            if capture.alive.swap(false, Ordering::AcqRel) {
                                let message = "框选输入线程已结束，请重新启用框选。";
                                capture.input_error(message.into());
                                let _ = capture.app.emit_to("main", "voice-terminal:selection-stopped",
                                    json!({"generation":capture.generation,"conversation_id":capture.conversation,"message":message}));
                            }
                        }
                    }
                    Err(error) => {
                        let _ = ready.send(Err(error));
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        let hwnd = started.recv().map_err(|_| "框选输入线程已退出")??;
        Ok(Self {
            pictures,
            generation,
            conversation,
            max_edge,
            target,
            hwnd,
            alive,
            thread: Some(worker),
            sequence,
            progress,
        })
    }
}

unsafe extern "system" fn proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_MOUSEACTIVATE => MA_NOACTIVATE as isize,
        WM_SETCURSOR => {
            unsafe {
                if GetWindowLongPtrW(hwnd, GWLP_USERDATA) == 0 {
                    return 1;
                }
                SetCursor(LoadCursorW(null_mut(), IDC_CROSS));
            }
            1
        }
        WM_CANCELMODE | WM_DISPLAYCHANGE => {
            unsafe {
                PostMessageW(hwnd, CANCEL, 0, 0);
            }
            0
        }
        // 鼠标捕获转移只改变事件投递，不代表用户结束选取；拖动由物理指针采样补齐。
        WM_CAPTURECHANGED => 0,
        _ => unsafe { DefWindowProcW(hwnd, msg, w, l) },
    }
}

struct InputWindow(HWND, Option<KeyboardRegistration>);
impl Drop for InputWindow {
    fn drop(&mut self) {
        if let Some(registration) = self.1.take() {
            registration.remove(self.0);
        }
        unsafe {
            DestroyWindow(self.0);
        }
    }
}

// 按下最后一步时开始计时；系统消息时间戳会绕回零。
fn text_tap(start: u32, end: u32, mouse: bool) -> bool {
    !mouse && end.wrapping_sub(start) < 250
}

#[test]
fn region_selection_tap_boundary() {
    assert_eq!(Hotkey::parse("Ctrl+C").unwrap().copy_key(), VK_INSERT);
    assert_eq!(Hotkey::parse("Ctrl+Insert").unwrap().copy_key(), 0x43);
    assert!(text_tap(1,250,false));
    assert!(!text_tap(1,251,false));
    assert!(!text_tap(1,252,false));
    assert!(!text_tap(1,40,true));
    assert!(text_tap(u32::MAX,2,false));
}

struct Selection {
    monitor: Display,
    original: HWND,
    focused: bool,
    draining: bool, // 松快捷键时仍压着鼠标，吞完尾随释放再归还底层窗口。
    cursor_increments: usize,
    gesture: Gesture,
    corners: Corners,
    painted: Option<Rect>,
    candidate: Option<Candidate>,
    release_sample: Option<(u32, Point)>, // release_sample（首次观测抬起的时刻与物理坐标）。
}

impl Selection {
    fn finish_drag(&mut self, point: Point, input: HWND, capture: &impl CaptureHandler) {
        self.release_sample = None;
        if let Some(rect) = self.gesture.finish(point, self.monitor.bounds) {
            self.candidate = Some(capture.candidate(
                &self.monitor,
                rect,
                self.original as usize,
                input as usize,
            ));
        }
    }
}

impl InputWindow {
    fn new(key: &Hotkey) -> Result<Self, String> {
        unsafe {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
        let class: Vec<u16> = "VoiceTerminalRegionSelection"
            .encode_utf16()
            .chain([0])
            .collect();
        static CLASS: OnceLock<Result<(), String>> = OnceLock::new();
        let instance = unsafe { GetModuleHandleW(null()) };
        CLASS
            .get_or_init(|| {
                win(
                    unsafe {
                        RegisterClassW(&WNDCLASSW {
                            lpfnWndProc: Some(proc),
                            hInstance: instance,
                            lpszClassName: class.as_ptr(),
                            hCursor: LoadCursorW(null_mut(), IDC_CROSS),
                            hbrBackground: GetStockObject(BLACK_BRUSH) as _,
                            ..Default::default()
                        })
                    }
                    .into(),
                    "注册框选窗口",
                )
            })
            .clone()?;
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_NOACTIVATE,
                class.as_ptr(),
                null(),
                WS_POPUP,
                0,
                0,
                1,
                1,
                null_mut(),
                null_mut(),
                instance,
                null(),
            )
        };
        if hwnd.is_null() {
            return Err("无法创建原生框选窗口。".into());
        }
        let mut window = Self(hwnd, None);
        win(
            unsafe { SetLayeredWindowAttributes(hwnd, 0, 12, LWA_ALPHA) },
            "设置轻遮罩",
        )?;
        win(
            unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) },
            "排除框选遮罩",
        )?;
        window.1 = Some(KeyboardRegistration::bind(key, hwnd)?);
        Ok(window)
    }
    fn enter(&self) -> Result<Selection, String> {
        let mut point = POINT::default();
        win(
            unsafe { GetPhysicalCursorPos(&mut point) },
            "定位选取显示器",
        )?;
        let monitor = display(unsafe { MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST) })?;
        let bounds = monitor.bounds;
        let original = unsafe { GetForegroundWindow() };
        let mut cursor = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        let mut clip = RECT::default();
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let mut notification = 0;
        let locked = unsafe {
            let hidden = GetCursorInfo(&mut cursor) != 0
                && (cursor.flags & CURSOR_SHOWING == 0 || cursor.hCursor.is_null());
            let confined = GetClipCursor(&mut clip) != 0
                && (clip.right - clip.left < GetSystemMetrics(SM_CXVIRTUALSCREEN)
                    || clip.bottom - clip.top < GetSystemMetrics(SM_CYVIRTUALSCREEN));
            let thread = GetWindowThreadProcessId(original, null_mut());
            let captured = thread != 0
                && GetGUIThreadInfo(thread, &mut gui) != 0
                && !gui.hwndCapture.is_null();
            let exclusive =
                windows_sys::Win32::UI::Shell::SHQueryUserNotificationState(&mut notification) >= 0
                    && notification == 3;
            hidden && (confined || captured || exclusive)
        };
        let corners = Corners::new()?;
        win(
            unsafe { SetLayeredWindowAttributes(self.0, 0, 12, LWA_ALPHA) },
            "设置轻遮罩",
        )?;
        win(
            unsafe {
                SetWindowPos(
                    self.0,
                    HWND_TOPMOST,
                    bounds.0,
                    bounds.1,
                    bounds.width(),
                    bounds.height(),
                    SWP_SHOWWINDOW | SWP_NOACTIVATE,
                )
            },
            "显示框选遮罩",
        )?;
        let focused = locked;
        let cursor_increments = if locked {
            match self.take_pointer() {
                Ok(count) => count,
                Err(error) => {
                    unsafe {
                        ShowWindow(self.0, SW_HIDE);
                    }
                    return Err(error);
                }
            }
        } else {
            0
        };
        unsafe {
            SetWindowLongPtrW(self.0, GWLP_USERDATA, 1);
            SetCursor(LoadCursorW(null_mut(), IDC_CROSS));
        }
        if unsafe { SetTimer(self.0, 1, 10, None) } == 0 {
            self.hide(original, focused, cursor_increments);
            return Err("无法监听框选快捷键释放。".into());
        }
        Ok(Selection {
            monitor,
            original,
            focused,
            draining: false,
            cursor_increments,
            corners,
            painted: None,
            gesture: Gesture::default(),
            candidate: None,
            release_sample: None,
        })
    }
    fn take_pointer(&self) -> Result<usize, String> {
        let mut cursor = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        unsafe {
            if SetForegroundWindow(self.0) == 0 || GetForegroundWindow() != self.0 {
                return Err("当前应用未交出鼠标，请切换为无边框窗口再框选。".into());
            }
            // 只在确已取得前台的输入线程解除限制，退出时配对平衡显示计数。
            ClipCursor(null());
            SetCursor(LoadCursorW(null_mut(), IDC_CROSS));
            let mut count = 0;
            while GetCursorInfo(&mut cursor) != 0
                && cursor.flags & CURSOR_SHOWING == 0
                && count < 16
            {
                count += 1;
                if ShowCursor(1) >= 0 {
                    break;
                }
            }
            Ok(count)
        }
    }
    fn hide(&self, original: HWND, focused: bool, cursor_increments: usize) {
        unsafe {
            SetWindowLongPtrW(self.0, GWLP_USERDATA, 0);
            KillTimer(self.0, 1);
            if GetCapture() == self.0 {
                ReleaseCapture();
            }
            for _ in 0..cursor_increments {
                ShowCursor(0);
            }
            let restore = focused && GetForegroundWindow() == self.0 && IsWindow(original) != 0;
            if restore {
                SetForegroundWindow(original);
            }
            ShowWindow(self.0, SW_HIDE);
        }
    }
    fn run(&self, key: &Hotkey, capture: &impl CaptureHandler) {
        let mut active: Option<Selection> = None;
        let mut pending: Option<(u32, text_capture::Target)> = None;
        let mut sequence = SequenceMatcher::for_binding(key);
        let mut msg = MSG::default();
        while unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) } > 0 {
            if msg.message == WM_CLOSE || !capture.is_alive() {
                break;
            }
            if msg.hwnd == self.0 && msg.message == WM_INPUT {
                capture.progress().input_events.fetch_add(1, Ordering::Relaxed);
                let edge =
                    sequence.input(key, msg.lParam, msg.time, unsafe { GetForegroundWindow() });
                unsafe {
                    DefWindowProcW(self.0, WM_INPUT, msg.wParam, msg.lParam);
                }
                msg.message = match edge {
                    KeyEdge::Cancel => {
                        if pending.is_some() { capture.resume_voice(); }
                        CANCEL
                    },
                    KeyEdge::Escape => CANCEL,
                    KeyEdge::Activate => WM_HOTKEY,
                    KeyEdge::Release => SEQUENCE_RELEASE,
                    KeyEdge::None => continue,
                };
            }
            if active.is_none() && msg.hwnd == self.0 {
                if let Some((start, target)) = pending {
                    let mouse = matches!(msg.message, WM_LBUTTONDOWN | WM_RBUTTONDOWN)
                        || (!capture.pictures() && unsafe {
                            GetAsyncKeyState(VK_LBUTTON.into()) != 0
                                || GetAsyncKeyState(VK_RBUTTON.into()) != 0
                        });
                    let cancel = msg.message == CANCEL || !target.valid()
                        || unsafe { GetAsyncKeyState(VK_ESCAPE.into()) } < 0;
                    let release = !key.held() || matches!(msg.message, WM_HOTKEY | SEQUENCE_RELEASE);
                    let long = !text_tap(start, msg.time, mouse);
                    if cancel || release || mouse {
                        pending = None;
                        self.hide(target.window as HWND, false, 0);
                        if cancel { capture.cancel(); continue; }
                        if release && !mouse {
                            capture.text(text_capture::Target { held: long, ..target });
                            if msg.message != WM_HOTKEY { continue; }
                        } else if !capture.pictures() {
                            capture.voice_only(false); continue;
                        }
                    } else {
                        continue;
                    }
                } else if msg.message != WM_HOTKEY {
                    unsafe { DispatchMessageW(&msg); }
                    continue;
                }
                if msg.message == WM_HOTKEY {
                    capture.begin();
                    let target = text_capture::Target::current();
                    if !key.held() {
                        // 消息队列延迟时，不把已经跨过长按分界的通知当作点按。
                        let now = unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount() };
                        if text_tap(msg.time, now, false) && target.valid()
                            && unsafe { GetAsyncKeyState(VK_ESCAPE.into()) } >= 0 {
                            capture.text(target);
                        } else { capture.cancel(); }
                        continue;
                    }
                    pending = Some((msg.time, target));
                    unsafe {
                        // 极低透明度的非激活层只接住首个鼠标落点。
                        if !capture.pictures() {
                            // 图像关闭时只采样按键，不拦截原应用鼠标。
                            GetAsyncKeyState(VK_LBUTTON.into());
                            GetAsyncKeyState(VK_RBUTTON.into());
                        } else {
                            SetLayeredWindowAttributes(self.0, 0, 1, LWA_ALPHA);
                            SetWindowPos(self.0, HWND_TOPMOST, GetSystemMetrics(SM_XVIRTUALSCREEN),
                                GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN),
                                GetSystemMetrics(SM_CYVIRTUALSCREEN), SWP_SHOWWINDOW | SWP_NOACTIVATE);
                        }
                        if SetTimer(self.0, 1, 10, None) == 0 {
                            pending = None;
                            self.hide(null_mut(), false, 0);
                            capture.cancel();
                            capture.input_error("无法监听快捷键释放".into());
                        }
                    }
                    continue;
                }
                let mut origin = POINT::default();
                if msg.message == WM_LBUTTONDOWN {
                    origin = POINT { x: msg.pt.x, y: msg.pt.y };
                }
                match self.enter() {
                    Ok(mut session) => {
                        if msg.message == WM_LBUTTONDOWN {
                            session.gesture.begin([origin.x, origin.y]);
                        }
                        capture.progress().activations.fetch_add(1, Ordering::Relaxed);
                        capture.progress().visible.store(true, Ordering::Release);
                        *capture.progress().error.lock().unwrap() = None;
                        *capture.progress().close_reason.lock().unwrap() = None;
                        active = Some(session);
                    }
                    Err(error) => {
                        capture.voice_only(true);
                        *capture.progress().error.lock().unwrap() = Some(error);
                    }
                }
                continue;
            }
            let Some(s) = active.as_mut() else {
                unsafe {
                    DispatchMessageW(&msg);
                }
                continue;
            };
            let bounds = s.monitor.bounds;
            let client_point = || {
                [
                    bounds.0 + i32::from(msg.lParam as i16),
                    bounds.1 + i32::from((msg.lParam >> 16) as i16),
                ]
            };
            let foreground = unsafe { GetForegroundWindow() };
            let invalid_focus = unsafe {
                IsIconic(s.original) != 0
                    || (!foreground.is_null() && if s.focused { foreground != self.0 } else { foreground != s.original })
            };
            let mut close = invalid_focus || msg.message == CANCEL;
            let mut reason = if invalid_focus { "前台窗口已切换" } else { "系统取消或显示布局变化" };
            if !close && s.draining {
                close = unsafe {
                    GetAsyncKeyState(VK_LBUTTON.into()) >= 0
                        && GetAsyncKeyState(VK_RBUTTON.into()) >= 0
                };
                reason = "已提交并收拢鼠标释放";
            } else if !close && msg.hwnd == self.0 {
                match msg.message {
                    WM_LBUTTONDOWN => {
                        // 光标隐藏也可能来自键盘、触摸或笔输入；普通点击不据此抢前台。
                        s.candidate.take();
                        s.release_sample = None;
                        s.gesture.begin(client_point());
                        if s.focused {
                            unsafe { SetCapture(self.0); }
                        }
                    }
                    WM_MOUSEMOVE if s.release_sample.is_none() => s.gesture.drag(client_point(), bounds),
                    WM_LBUTTONUP => {
                        s.finish_drag(client_point(), self.0, capture);
                        unsafe {
                            if GetCapture() == self.0 {
                                ReleaseCapture();
                            }
                        }
                    }
                    WM_RBUTTONDOWN => {
                        s.gesture = Gesture::default();
                        s.candidate.take();
                        s.release_sample = None;
                        s.corners.hide();
                        s.painted = None;
                    }
                    WM_TIMER | WM_KEYUP | WM_SYSKEYUP | WM_HOTKEY | SEQUENCE_RELEASE => {
                        if unsafe { GetAsyncKeyState(VK_ESCAPE.into()) } < 0 {
                            close = true;
                            reason = "用户按退出键取消";
                        } else if !key.held() || matches!(msg.message, WM_HOTKEY | SEQUENCE_RELEASE)
                        {
                            reason = "快捷键已松开";
                            if s.gesture.start.is_some() {
                                if let Some((_, point)) = s.release_sample {
                                    s.finish_drag(point, self.0, capture);
                                } else {
                                    let mut p = POINT::default();
                                    if unsafe { GetPhysicalCursorPos(&mut p) } != 0 {
                                        s.finish_drag([p.x, p.y], self.0, capture);
                                    }
                                }
                            }
                            if let Some(candidate) = s.candidate.take() {
                                capture.submit(candidate);
                            } else {
                                capture.voice_only(false);
                            }
                            s.draining = unsafe {
                                GetAsyncKeyState(VK_LBUTTON.into()) < 0
                                    || GetAsyncKeyState(VK_RBUTTON.into()) < 0
                            };
                            if s.draining {
                                s.corners.hide();
                                unsafe {
                                    SetLayeredWindowAttributes(self.0, 0, 1, LWA_ALPHA);
                                }
                            } else {
                                close = true;
                            }
                            // 禁止按键重复，故第二次按下通知意味着其间确实已松开过一次。
                            if msg.message == WM_HOTKEY && !s.draining {
                                unsafe {
                                    PostMessageW(self.0, WM_HOTKEY, msg.wParam, msg.lParam);
                                }
                            }
                        } else {
                            // 普通遮罩保持不激活，不抢后台鼠标捕获；定时采样补齐边缘拖动与抬起。
                            if s.gesture.start.is_some() {
                                let mut p = POINT::default();
                                if unsafe { GetPhysicalCursorPos(&mut p) } != 0 {
                                    if unsafe { GetAsyncKeyState(VK_LBUTTON.into()) } >= 0 {
                                        if s.release_sample.is_none() {
                                            s.release_sample = Some((msg.time, [p.x, p.y]));
                                            capture.progress().release_samples.fetch_add(1, Ordering::Relaxed);
                                        }
                                        let (at, point) = s.release_sample.unwrap();
                                        // 先给真实抬起消息机会；捕获被别窗拿走时也用最早的抬起点封定。
                                        if msg.time.wrapping_sub(at) >= MOUSE_RELEASE_GRACE_MS {
                                            s.finish_drag(point, self.0, capture);
                                        }
                                    } else {
                                        s.release_sample = None;
                                        s.gesture.drag([p.x, p.y], bounds);
                                    }
                                }
                            }
                            if s.gesture.rect != s.painted {
                                s.painted = s.gesture.rect;
                                if let Some(rect) = s.painted {
                                    if let Err(error) = s.corners.render(
                                        Target::Screen(rect.into()),
                                        Some(Pose {
                                            alpha: 235,
                                            offset: 0,
                                        }),
                                    ) {
                                        capture.input_error(error);
                                        close = true;
                                        reason = "选区四角渲染失败";
                                    }
                                } else {
                                    s.corners.hide();
                                }
                            }
                        }
                    }
                    _ => unsafe {
                        DispatchMessageW(&msg);
                    },
                }
            } else if !close {
                unsafe {
                    DispatchMessageW(&msg);
                }
            }
            if close {
                capture.cancel();
                *capture.progress().close_reason.lock().unwrap() = Some(reason);
                self.hide(s.original, s.focused, s.cursor_increments);
                capture.progress().visible.store(false, Ordering::Release);
                active.take();
            }
        }
        capture.cancel();
        if let Some(s) = active {
            *capture.progress().close_reason.lock().unwrap() = Some("框选绑定已撤销");
            self.hide(s.original, s.focused, s.cursor_increments);
        }
        capture.progress().visible.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn region_selection_only_last_completed_or_live_drag_survives() {
        let bounds = Bounds(-200, 0, 0, 200);
        let mut g = Gesture::default();
        g.begin([-20, 31]);
        assert_eq!(g.finish([-120, 12], bounds), Some([-120, 12, -20, 31]));
        g.begin([-30, 30]);
        assert!(g.rect.is_none());
        g.drag([40, 25], bounds);
        assert_eq!(g.rect, Some([-30, 25, 0, 30]));
        g = Gesture::default();
        assert_eq!(g.finish([-10, 25], bounds), None);
    }
    #[test]
    fn region_selection_binding_requires_an_unambiguous_chord() {
        assert!(Hotkey::parse(DEFAULT_HOTKEY).is_ok());
        assert!(Hotkey::parse("shift+9").is_ok());
        assert!(Hotkey::parse("F8").is_ok());
        assert!(Hotkey::parse("Shift+F11").is_ok());
        for bad in ["Q", "F12", "Ctrl+Ctrl+Q", "Alt+Shift", "Ctrl+QQ", "Win+V"] {
            assert!(Hotkey::parse(bad).is_err());
        }
    }

    #[test]
    fn region_selection_native_hotkey_conflict_release_and_overlay_styles() {
        let key = Hotkey::parse("Ctrl+Alt+Shift+8").unwrap();
        let window = InputWindow::new(&key).unwrap();
        assert!(key.probe().is_err());
        let style = unsafe { GetWindowLongPtrW(window.0, GWL_EXSTYLE) } as u32;
        assert_ne!(style & WS_EX_LAYERED, 0);
        assert_ne!(style & WS_EX_NOACTIVATE, 0);
        assert_eq!(style & WS_EX_TRANSPARENT, 0);
        assert_eq!(
            unsafe { SendMessageW(window.0, WM_MOUSEACTIVATE, 0, 0) },
            MA_NOACTIVATE as isize
        );
        let mut affinity = 0;
        assert_ne!(
            unsafe { GetWindowDisplayAffinity(window.0, &mut affinity) },
            0
        );
        assert_eq!(affinity, WDA_EXCLUDEFROMCAPTURE);
        drop(window);
        key.probe().unwrap();
    }

    #[test]
    #[ignore = "需要交互桌面，仅在自建小窗口内采样，不移动鼠标或向其他应用发送输入"]
    fn region_selection_live_frames_while_dragging() {
        use std::time::Instant;
        use windows_sys::Win32::Graphics::{Dwm::DwmFlush, Gdi::*};
        let overlay = InputWindow::new(&Hotkey::parse("Ctrl+Alt+Shift+9").unwrap()).unwrap();
        let monitor =
            display(unsafe { MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTONEAREST) })
                .unwrap();
        let (x, y) = (monitor.bounds.0 + 64, monitor.bounds.1 + 64);
        let bounds = RECT {
            left: 0,
            top: 0,
            right: 192,
            bottom: 128,
        };
        let class: Vec<u16> = "STATIC".encode_utf16().chain([0]).collect();
        let foreground = unsafe { GetForegroundWindow() };
        let fixture = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST,
                class.as_ptr(),
                null(),
                WS_POPUP,
                x,
                y,
                192,
                128,
                null_mut(),
                null_mut(),
                GetModuleHandleW(null()),
                null(),
            )
        };
        assert!(!fixture.is_null());
        unsafe {
            ShowWindow(fixture, SW_SHOWNOACTIVATE);
            UpdateWindow(fixture);
            SetWindowPos(
                overlay.0,
                HWND_TOPMOST,
                x,
                y,
                192,
                128,
                SWP_SHOWWINDOW | SWP_NOACTIVATE,
            );
            UpdateWindow(overlay.0);
            DwmFlush();
        }
        let point = POINT {
            x: x + 90,
            y: y + 60,
        };
        assert_eq!(unsafe { WindowFromPoint(point) }, overlay.0);
        let fixture_dc = unsafe { GetDC(fixture) };
        let display_dc = unsafe { GetDC(null_mut()) };
        let mut corners = Corners::new().unwrap();
        let mut render_times = Vec::new();
        let mut colors = Vec::new();
        for step in 0..24 {
            let brush =
                unsafe { CreateSolidBrush(if step % 2 == 0 { 0x0000bf } else { 0xbf0000 }) };
            unsafe {
                FillRect(fixture_dc, &bounds, brush);
                DeleteObject(brush);
                GdiFlush();
            }
            let started = Instant::now();
            corners
                .render(
                    Target::Screen(Bounds(x + 8, y + 8, x + 100 + step * 2, y + 108)),
                    Some(Pose {
                        alpha: 235,
                        offset: 0,
                    }),
                )
                .unwrap();
            render_times.push(started.elapsed().as_micros());
            unsafe {
                DwmFlush();
                colors.push(GetPixel(display_dc, point.x, point.y));
            }
        }
        unsafe {
            ReleaseDC(null_mut(), display_dc);
            ReleaseDC(fixture, fixture_dc);
            DestroyWindow(fixture);
        }
        assert_eq!(unsafe { GetForegroundWindow() }, foreground);
        let changes = colors.windows(2).filter(|p| p[0] != p[1]).count();
        assert!(changes >= 20, "拖框期间 24 帧仅呈现 {changes} 次变化");
        render_times.sort_unstable();
        println!(
            "实屏动态夹具 24 帧，画面变化 {changes} 次；四角更新调用第 95 百分位 {} 微秒。",
            render_times[22]
        );
    }
}
