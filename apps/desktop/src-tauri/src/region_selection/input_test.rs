//! 隔离窗口的真实输入回归：复用正式消息循环、系统热键和截屏，只替换材料接收端。
use super::*;
use std::time::{Duration, Instant};
use asonai_desktop_common::native_screen::ScreenCaptureRuntime;

const SHOW_EDIT: u32 = WM_APP + 107; // SHOW_EDIT（创建测试文本框）
const TAKE_MOUSE: u32 = WM_APP + 101; // TAKE_MOUSE（夹具实际取得鼠标捕获）。
const RELEASE_MOUSE: u32 = WM_APP + 102; // RELEASE_MOUSE（夹具释放鼠标捕获）。
unsafe extern "system" fn fixture_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        SHOW_EDIT => unsafe {
            let input: Vec<_> = "EDIT".encode_utf16().chain([0]).collect();
            let sample: Vec<_> = "abc中文xyz".encode_utf16().chain([0]).collect();
            let edit = CreateWindowExW(0,input.as_ptr(),sample.as_ptr(),WS_CHILD|WS_VISIBLE,
                10,10,250,30,hwnd,null_mut(),GetModuleHandleW(null()),null());
            SetFocus(edit);
            edit as isize
        },
        TAKE_MOUSE => { unsafe { SetCapture(hwnd); } 0 }
        RELEASE_MOUSE => { unsafe { ReleaseCapture(); } 0 }
        _ => unsafe { DefWindowProcW(hwnd, msg, w, l) },
    }
}

struct FixtureCapture {
    taps: mpsc::Sender<text_capture::Target>, // taps（短按目标）
    alive: Arc<AtomicBool>, // alive（本次隔离输入循环存活）。
    progress: Arc<Progress>, // progress（复用正式阶段计数）。
    candidates: Arc<AtomicU64>, // candidates（已完成候选取图次数）。
    result: mpsc::Sender<Result<Value, String>>, // result（已提交的真实截图）。
    rects: Arc<Mutex<Vec<Rect>>>, // rects（实际请求截取的物理矩形）。
}
impl CaptureHandler for FixtureCapture {
    fn text(&self, target: text_capture::Target) { self.taps.send(target).unwrap(); }
    fn is_alive(&self) -> bool { self.alive.load(Ordering::Acquire) }
    fn progress(&self) -> &Progress { &self.progress }
    fn input_error(&self, error: String) { *self.progress.error.lock().unwrap() = Some(error); }
    fn candidate(&self, monitor: &Display, rect: Rect, _original: usize, overlay: usize) -> Candidate {
        self.rects.lock().unwrap().push(rect);
        let (send, receive) = oneshot::channel();
        let bounds = monitor.bounds;
        let id = monitor.id.clone();
        let candidates = self.candidates.clone();
        thread::spawn(move || {
            let result = asonai_desktop_common::native_screen::capture_selection(
                &ScreenCaptureRuntime::default(), &[overlay], &id,
                [bounds.0, bounds.1, bounds.2, bounds.3], rect, 1920,
            );
            let _ = send.send(result);
            candidates.fetch_add(1, Ordering::Release);
        });
        receive
    }
    fn submit(&self, candidate: Candidate) {
        self.progress.submissions.fetch_add(1, Ordering::Relaxed);
        let result = self.result.clone();
        thread::spawn(move || {
            let packet = candidate.blocking_recv().unwrap_or_else(|_| Err("夹具取图已结束".into()));
            let _ = result.send(packet);
        });
    }
}

fn keyboard(pressed: bool) {
    let input = INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT {
        wVk: VK_F8, dwFlags: if pressed { 0 } else { KEYEVENTF_KEYUP }, ..Default::default()
    } } };
    assert_eq!(unsafe { SendInput(1, &input, size_of::<INPUT>() as i32) }, 1);
}
fn pointer(x: i32, y: i32, flags: u32) {
    let (left, top, width, height) = unsafe { (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
        GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN)) };
    let input = INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT {
        dx: ((i64::from(x-left)*65536+32768)/i64::from(width)) as i32,
        dy: ((i64::from(y-top)*65536+32768)/i64::from(height)) as i32,
        dwFlags: flags | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ..Default::default()
    } } };
    assert_eq!(unsafe { SendInput(1, &input, size_of::<INPUT>() as i32) }, 1);
}
fn wait_for(reason: &str, check: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !check() {
        assert!(Instant::now() < deadline, "等待{reason}超时");
        thread::sleep(Duration::from_millis(10));
    }
}

struct Cleanup {
    alive: Arc<AtomicBool>, // alive（结束夹具输入线程）。
    input: usize, // input（隔离输入窗口句柄）。
    fixture: usize, // fixture（隔离背景窗口句柄）。
    worker: Option<thread::JoinHandle<()>>, // worker（回收本次线程）。
    cursor: POINT, // cursor（开始前物理指针位置）。
    foreground: usize, // foreground（开始前的前台窗口）。
    dpi: DPI_AWARENESS_CONTEXT, // dpi（开始前的线程缩放感知上下文）。
}
impl Drop for Cleanup {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        let restore = unsafe { GetForegroundWindow() } as usize;
        // 只释放本测试注入的按键；窗口消失前先唤醒消息循环。
        let release = [
            INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT {
                wVk: VK_F8, dwFlags: KEYEVENTF_KEYUP, ..Default::default() } } },
            INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT {
                dwFlags: MOUSEEVENTF_LEFTUP, ..Default::default() } } },
        ];
        unsafe {
            SendInput(release.len() as u32, release.as_ptr(), size_of::<INPUT>() as i32);
            PostMessageW(self.input as HWND, WM_CLOSE, 0, 0);
        }
        if let Some(worker) = self.worker.take() { let _ = worker.join(); }
        unsafe {
            SetCursorPos(self.cursor.x, self.cursor.y);
            if restore == self.fixture || restore == self.input { SetForegroundWindow(self.foreground as HWND); }
            SetThreadDpiAwarenessContext(self.dpi);
        }
    }
}

#[test]
#[ignore = "需要交互桌面，在隔离夹具内实际按住 F8（功能键）并点击拖动，结束后恢复指针与焦点"]
fn region_selection_real_click_drag_release_and_capture_handoff() {
    assert!(unsafe { GetAsyncKeyState(VK_F8.into()) } >= 0, "夹具启动前 F8（功能键）必须已松开");
    assert!(unsafe { GetAsyncKeyState(VK_LBUTTON.into()) } >= 0, "夹具启动前鼠标左键必须已松开");
    let dpi = unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    let mut cursor = POINT::default();
    assert_ne!(unsafe { GetPhysicalCursorPos(&mut cursor) }, 0);
    let foreground = unsafe { GetForegroundWindow() } as usize;
    let alive = Arc::new(AtomicBool::new(true));
    let progress = Arc::new(Progress::default());
    let candidates = Arc::new(AtomicU64::new(0));
    let rects = Arc::new(Mutex::new(Vec::new()));
    let (result, images) = mpsc::channel();
    let (ready, receive) = mpsc::sync_channel(1);
    let (taps, received) = mpsc::channel();
    let capture = FixtureCapture { taps, alive: alive.clone(), progress: progress.clone(), candidates: candidates.clone(), result, rects: rects.clone() };
    let worker = thread::spawn(move || {
        unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); }
        let monitor = display(unsafe { MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST) }).unwrap();
        let (x, y) = (monitor.bounds.0 + 100, monitor.bounds.1 + 100);
        let class: Vec<u16> = "AsonaiSelectionInputFixture".encode_utf16().chain([0]).collect();
        assert_ne!(unsafe { RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(fixture_proc),
            hInstance: GetModuleHandleW(null()), lpszClassName: class.as_ptr(),
            hbrBackground: GetStockObject(BLACK_BRUSH) as _, ..Default::default() }) }, 0);
        let fixture = unsafe { CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST, class.as_ptr(), null(),
            WS_POPUP | WS_VISIBLE, x, y, 320, 240, null_mut(), null_mut(), GetModuleHandleW(null()), null()) };
        assert!(!fixture.is_null());
        let input = InputWindow::new(&Hotkey::double("F8, F8").unwrap()).unwrap();
        ready.send((input.0 as usize, fixture as usize, x, y)).unwrap();
        input.run(&Hotkey::double("F8, F8").unwrap(), &capture);
        drop(input);
        unsafe { DestroyWindow(fixture); }
    });
    let (input, fixture, x, y) = receive.recv_timeout(Duration::from_secs(5)).unwrap();
    let _cleanup = Cleanup { alive, input, fixture, worker: Some(worker), cursor, foreground, dpi };
    assert_ne!(unsafe { SetCursorPos(x + 40, y + 40) }, 0);
    wait_for("独立输入窗口显示", || unsafe { WindowFromPoint(POINT { x: x + 40, y: y + 40 }) } as usize == fixture);
    assert_eq!(unsafe { WindowFromPoint(POINT { x: x + 40, y: y + 40 }) } as usize, fixture,
        "只允许在本测试的隔离窗口内发送输入");
    pointer(x + 40, y + 40, MOUSEEVENTF_LEFTDOWN);
    pointer(x + 40, y + 40, MOUSEEVENTF_LEFTUP);
    wait_for("隔离夹具取得前台", || unsafe { GetForegroundWindow() } as usize == fixture);
    thread::sleep(Duration::from_millis(50));
    keyboard(true);
    keyboard(false);
    thread::sleep(Duration::from_millis(40));
    keyboard(true);
    thread::sleep(Duration::from_millis(320));
    assert!(!progress.visible.load(Ordering::Acquire));
    pointer(x + 40, y + 40, MOUSEEVENTF_LEFTDOWN);
    wait_for("框选遮罩显示", || progress.visible.load(Ordering::Acquire));
    thread::sleep(Duration::from_millis(40));
    pointer(x + 40, y + 40, MOUSEEVENTF_LEFTUP);
    thread::sleep(Duration::from_millis(60));
    assert!(progress.visible.load(Ordering::Acquire), "空点击不应结束框选");
    assert_eq!(progress.submissions.load(Ordering::Acquire), 0);
    assert_eq!(unsafe { GetForegroundWindow() } as usize, fixture, "普通点击不应抢前台");

    // 系统通知捕获转移不等于用户结束整场框选。
    unsafe { SendMessageW(input as HWND, WM_CAPTURECHANGED, 0, fixture as isize); }
    thread::sleep(Duration::from_millis(60));
    assert!(progress.visible.load(Ordering::Acquire), "鼠标捕获转移不应取消仍按住热键的框选");
    pointer(x + 40, y + 40, MOUSEEVENTF_LEFTDOWN);
    thread::sleep(Duration::from_millis(30));
    for step in 1..=5 {
        pointer(x + 40 + step * 20, y + 40 + step * 12, 0);
        thread::sleep(Duration::from_millis(20));
    }
    pointer(x + 140, y + 100, MOUSEEVENTF_LEFTUP);
    wait_for("真实选区取图", || candidates.load(Ordering::Acquire) > 0);
    assert_eq!(rects.lock().unwrap().last(), Some(&[x + 40, y + 40, x + 140, y + 100]));
    assert!(progress.visible.load(Ordering::Acquire), "松开左键应保留选区");
    assert_eq!(progress.submissions.load(Ordering::Acquire), 0);

    // 拖动期间由另一个窗口实际拿走捕获，抬起不会投给遮罩。
    let samples = progress.release_samples.load(Ordering::Acquire);
    pointer(x + 60, y + 70, MOUSEEVENTF_LEFTDOWN);
    thread::sleep(Duration::from_millis(40));
    unsafe { SendMessageW(fixture as HWND, TAKE_MOUSE, 0, 0); }
    let mut gui = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    assert_ne!(unsafe { GetGUIThreadInfo(GetWindowThreadProcessId(fixture as HWND, null_mut()), &mut gui) }, 0);
    assert_eq!(gui.hwndCapture as usize, fixture);
    pointer(x + 180, y + 130, 0);
    thread::sleep(Duration::from_millis(30));
    pointer(x + 180, y + 130, MOUSEEVENTF_LEFTUP);
    wait_for("采样发现漏投递的抬起", || progress.release_samples.load(Ordering::Acquire) > samples);
    pointer(x + 220, y + 170, 0);
    wait_for("丢失抬起仍封定原选区", || candidates.load(Ordering::Acquire) >= 2);
    assert!(progress.visible.load(Ordering::Acquire));
    assert_eq!(rects.lock().unwrap().last(), Some(&[x + 60, y + 70, x + 180, y + 130]));
    unsafe { SendMessageW(fixture as HWND, RELEASE_MOUSE, 0, 0); }
    keyboard(false);
    let packet = images.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    wait_for("松热键关闭遮罩", || !progress.visible.load(Ordering::Acquire));
    assert_eq!(packet["crop_rect"], json!([x + 60, y + 70, x + 180, y + 130]));
    assert_eq!(packet["attachments"].as_array().unwrap().len(), 2);
    assert!(packet.get("window_image").is_none());
    assert_eq!(progress.submissions.load(Ordering::Acquire), 1);
    assert_eq!(*progress.close_reason.lock().unwrap(), Some("快捷键已松开"));
    assert!(images.try_recv().is_err());
    assert!(progress.error.lock().unwrap().is_none());
    assert!(received.try_recv().is_err());
    // 短于长按分界的真实拖动也必须保留起点并只触发截图。
    assert_eq!(unsafe { GetForegroundWindow() } as usize, fixture);
    keyboard(true);
    keyboard(false);
    thread::sleep(Duration::from_millis(40));
    keyboard(true);
    thread::sleep(Duration::from_millis(45));
    pointer(x + 50, y + 60, MOUSEEVENTF_LEFTDOWN);
    wait_for("提前激活框选", || progress.visible.load(Ordering::Acquire));
    pointer(x + 160, y + 120, MOUSEEVENTF_LEFTUP);
    thread::sleep(Duration::from_millis(40));
    keyboard(false);
    let second = images.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    assert_eq!(second["crop_rect"], json!([x + 50, y + 60, x + 160, y + 120]));
    assert!(received.try_recv().is_err());
    wait_for("第二次松键关闭遮罩", || !progress.visible.load(Ordering::Acquire));
    let edit = unsafe { SendMessageW(fixture as HWND, SHOW_EDIT, 0, 0) } as HWND;
    assert!(!edit.is_null());
    unsafe { SendMessageW(edit, 0xb1, 3, 5); } // EM_SETSEL（选中中文）
    // 仅在隔离窗口中短按，验证无截图和无重复提交。
    assert_eq!(unsafe { GetForegroundWindow() } as usize, fixture);
    keyboard(true);
    keyboard(false);
    thread::sleep(Duration::from_millis(40));
    keyboard(true);
    thread::sleep(Duration::from_millis(40));
    keyboard(false);
    let target=received.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(target.window, fixture);
    assert_eq!(text_capture::read(target, &_cleanup.alive, 0x43).unwrap(), "中文");
    unsafe { SendMessageW(edit, 0xb1, 0, 0); }
    let current = text_capture::Target::current();
    assert_eq!(text_capture::read(current, &_cleanup.alive, 0x43).unwrap(), "abc中文xyz");
    // 原选区取消后不能沿用上一次按键提交全文。
    assert!(text_capture::read(target, &_cleanup.alive, 0x43).is_err());
    assert_eq!(unsafe { GetWindowTextLengthW(edit) }, 8);
    assert_eq!(progress.submissions.load(Ordering::Acquire), 2);
    assert!(!progress.visible.load(Ordering::Acquire));
}
