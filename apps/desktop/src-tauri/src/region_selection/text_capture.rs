//! 在工作池读取选区，长按保留原输入位置。
use super::*;
use windows::Win32::{
    System::{Com::*, Ole::*},
    UI::Accessibility::*,
};
use windows_sys::Win32::System::{DataExchange::*, Memory::*};

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Target {
    pub window: usize,
    pub focus: usize,
    pub held: bool,
    pub image: bool,
    pub caret: Option<(usize, i32, i32)>, // caret（原生插入点窗口和位置）。
}
impl Target {
    pub fn current() -> Self {
        unsafe {
            let window = GetForegroundWindow();
            let mut gui = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as _,
                ..Default::default()
            };
            GetGUIThreadInfo(GetWindowThreadProcessId(window, null_mut()), &mut gui);
            Self {
                held: false,
                image: false,
                window: window as usize,
                focus: gui.hwndFocus as usize,
                caret: (!gui.hwndCaret.is_null()).then_some((
                    gui.hwndCaret as usize,
                    gui.rcCaret.left,
                    gui.rcCaret.top,
                )),
            }
        }
    }
    pub fn valid(self) -> bool {
        self.window != 0
            && self
                == Self {
                    held: self.held,
                    image: self.image,
                    ..Self::current()
                }
    }
}

// 每次跨进程读取只占用阻塞工作池。绑定销毁时取消本任务仍在执行的组件调用。
fn worker<T: Send + 'static>(
    capture: &Capture,
    read: impl FnOnce() -> T + Send + 'static,
) -> oneshot::Receiver<T> {
    let (send, receive) = oneshot::channel();
    let (done, finished) = oneshot::channel::<()>();
    let mut scope = capture.text_scope.subscribe();
    let owner = Arc::new(Mutex::new(None));
    let running = owner.clone();
    let alive = capture.alive.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !alive.load(Ordering::Acquire) {
            return;
        }
        let Ok(_apartment) = Apartment::enter() else {
            return;
        };
        let cancelable = unsafe { CoEnableCallCancellation(None) }.is_ok();
        if cancelable {
            *running.lock().unwrap() =
                Some(unsafe { windows_sys::Win32::System::Threading::GetCurrentThreadId() });
        }
        if alive.load(Ordering::Acquire) {
            let _ = send.send(read());
        }
        *running.lock().unwrap() = None;
        if cancelable {
            let _ = unsafe { CoDisableCallCancellation(None) };
        }
        let _ = done.send(());
    });
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = finished => {},
            _ = scope.changed() => {
                if let Some(thread) = *owner.lock().unwrap() {
                    let _ = unsafe { CoCancelCall(thread, 0) };
                }
            }
        }
    });
    receive
}

struct Apartment;
impl Apartment {
    fn enter() -> Result<Self, &'static str> {
        unsafe { OleInitialize(None) }.map_err(|_| "无法初始化文字读取")?;
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { OleUninitialize() }
    }
}

// 界面自动化的运行时编号只用于核对同一手势内的控件，不写入会话。
fn focus_id(element: &IUIAutomationElement) -> Option<Vec<i32>> {
    unsafe {
        let values = element.GetRuntimeId().ok()?;
        if values.is_null() {
            return None;
        }
        let result = (|| {
            if SafeArrayGetDim(values) != 1 || (*values).cbElements != 4 {
                return None;
            }
            let count = SafeArrayGetUBound(values, 1)
                .ok()?
                .checked_sub(SafeArrayGetLBound(values, 1).ok()?)?
                .checked_add(1)?;
            if count <= 0 {
                return None;
            }
            let mut data = null_mut();
            SafeArrayAccessData(values, &mut data).ok()?;
            let id = (!data.is_null())
                .then(|| std::slice::from_raw_parts(data.cast::<i32>(), count as usize).to_vec());
            let _ = SafeArrayUnaccessData(values);
            id
        })();
        let _ = SafeArrayDestroy(values);
        result
    }
}

pub(super) fn probe(capture: &Capture) {
    let snapshot = Arc::new(OnceLock::new());
    capture.focus_snapshot.replace(snapshot.clone());
    let target = Target::current();
    if target.caret.is_some() {
        return;
    }
    // 快按不等待旁路查询。按住时可检查同一网页窗口中的焦点变化。
    drop(worker(capture, move || {
        let api: IUIAutomation =
            unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
        let element = unsafe { api.GetFocusedElement() }.ok()?;
        if target.valid() {
            let _ = snapshot.set(focus_id(&element)?);
        }
        Some(())
    }));
}

#[derive(Default)]
struct Material {
    full: bool,
    image: Option<Vec<u8>>,
}

pub(super) fn submit(capture: &Capture, mut target: Target) {
    target.image = capture.pictures;
    let app = capture.app.clone();
    let alive = capture.alive.clone();
    let Some(id) = capture.gesture_id.take() else {
        return;
    };
    let base =
        json!({"id":id,"generation":capture.generation,"conversation_id":capture.conversation});
    let mut release = base.clone();
    release["stage"] = json!("release");
    release["held"] = json!(target.held);
    release["device_time_us"] =
        json!(voice_desktop_common::wasapi_capture::monotonic_device_time_us().ok());
    if app
        .emit_to("main", "voice-terminal:text-selection", release)
        .is_err()
    {
        capture.input_error("主动输入松键通知未送达。".into());
        return;
    }
    let copy_key = capture.copy_key;
    let snapshot = capture.focus_snapshot.borrow().clone();
    let worker_alive = alive.clone();
    let mut scope = capture.text_scope.subscribe();
    let desktop = capture.desktop.clone();
    let remote = capture.target.clone();
    let local = !capture.resolve_upload && remote.is_none();
    let generation = capture.generation;
    let conversation = capture.conversation.clone();
    let key = id.clone();
    let conversation_id = conversation.clone();
    let receiver = worker(capture, move || {
        let mut source =
            voice_desktop_common::native_screen::observation_identity(target.window as u64)
                .unwrap_or(Value::Null);
        if let Some(row) = source.as_object_mut() {
            row.insert("focus".into(), json!(target.focus));
            row.insert("caret".into(), json!(target.caret));
        }
        let mut material = Material::default();
        let text = read_content(target, &worker_alive, copy_key, &mut material, &snapshot)?;
        if !target.valid() {
            return Err("目标已变化");
        }
        let (stage, body) = if let Some(raw) = material.image {
            use base64::Engine;
            let png = compress_dib(&raw);
            let (stage, bytes) = match &png {
                Some(data) => ("png", data.as_ref()),
                None => ("dib", raw.as_slice()),
            };
            (
                stage,
                base64::engine::general_purpose::STANDARD.encode(bytes),
            )
        } else if text.is_empty() {
            ("position", text)
        } else {
            ("text", text)
        };
        // 单片以内直接发送。大图只让网页转交票据，通道不可用时仍保留原分片能力。
        let mut packet = Value::Object(Default::default());
        if matches!(stage, "png" | "dib") && body.len() > 40_000 && body.len() <= 16 * 1024 * 1024 {
            packet["format"] = json!(stage);
        }
        packet["source"] = source;
        packet["data"] = Value::String(body);
        let shared = if local && packet.get("format").is_some() {
            material::Material::create(&key, &conversation_id, generation, &packet).ok()
        } else {
            None
        };
        Ok((stage, packet, material.full, shared))
    });
    tauri::async_runtime::spawn(async move {
        let result = tokio::select! {
            _ = scope.changed() => None,
            result = receiver => result.ok().and_then(Result::ok),
        };
        if let Some((stage, mut packet, full, shared)) =
            result.filter(|_| alive.load(Ordering::Acquire))
        {
            let mut row = base.clone();
            let ticket = if let Some(material) = &shared {
                Some(material.ticket.clone())
            } else if let Some(target) = remote.filter(|_| packet.get("format").is_some()) {
                upload_selection(
                    &desktop,
                    &target,
                    &id,
                    &conversation,
                    generation,
                    &packet,
                    &alive,
                )
                .await
                .ok()
            } else {
                None
            };
            if !alive.load(Ordering::Acquire) {
                row["stage"] = json!("abort");
                let _ = app.emit_to("main", "voice-terminal:text-selection", row);
                return;
            }
            if let Some(ticket) = ticket {
                row["stage"] = json!("picture");
                row["material"] = ticket;
                if app
                    .emit_to("main", "voice-terminal:text-selection", row.clone())
                    .is_ok()
                {
                    if let Some(material) = shared {
                        tauri::async_runtime::spawn_blocking(move || material.wait(&alive));
                    }
                    return;
                }
                row.as_object_mut().unwrap().remove("material");
            }
            row["stage"] = json!(stage);
            row["source"] = packet["source"].take();
            row["held"] = json!(target.held);
            if full {
                row["mode"] = json!("full");
            }
            if stage != "position" {
                row["text"] = packet["data"].take();
            }
            if app
                .emit_to("main", "voice-terminal:text-selection", row)
                .is_ok()
            {
                return;
            }
        }
        let mut abort = base;
        abort["stage"] = json!("abort");
        let _ = app.emit_to("main", "voice-terminal:text-selection", abort);
    });
}

// 仅转换常见未压缩的红绿蓝位图。调色板、位掩码等其余布局走原始格式兼容路径。
fn compress_dib(raw: &[u8]) -> Option<Arc<[u8]>> {
    let int = |i| Some(i32::from_le_bytes(raw.get(i..i + 4)?.try_into().ok()?));
    if int(0)? != 40 || int(16)? != 0 || int(32)? != 0 || raw.get(12..14)? != [1, 0] {
        return None;
    }
    let width = usize::try_from(int(4)?).ok()?;
    let rows = int(8)?;
    let height = rows.unsigned_abs() as usize;
    let bpp = match raw.get(14..16)? {
        [24, 0] => 3,
        [32, 0] => 4,
        _ => return None,
    };
    if width == 0 || height == 0 {
        return None;
    }
    let stride = width.checked_mul(bpp)?.checked_add(3)? & !3;
    let pixels = raw.get(40..40usize.checked_add(stride.checked_mul(height)?)?)?;
    let mut rgb = Vec::with_capacity(width * height * 3);
    for y in 0..height {
        let i = if rows > 0 { height - 1 - y } else { y } * stride;
        for p in pixels[i..i + width * bpp].chunks_exact(bpp) {
            rgb.extend_from_slice(&[p[2], p[1], p[0]]);
        }
    }
    voice_desktop_common::screen_observation::encode_rgb_png(&rgb, width, height).ok()
}

// 标准编辑框的自动化提供程序可能把空选区和不支持选区混为一谈。
// EM_GETSEL（读取起止位置）使用两个完整的 32 位偏移，避免长文被截断。
fn standard_edit(target: Target, material: &mut Material) -> Result<Option<String>, &'static str> {
    let edit = target.focus as HWND;
    unsafe {
        let mut class = [0u16; 32];
        let n = GetClassNameW(edit, class.as_mut_ptr(), class.len() as i32);
        if n <= 0 || !String::from_utf16_lossy(&class[..n as usize]).eq_ignore_ascii_case("Edit") {
            return Ok(None);
        }
        let style = GetWindowLongW(edit, GWL_STYLE);
        // 仅在系统已判定窗口失去响应或退出时中止跨进程读取，正常处理没有业务时限。
        let send = |msg, w, l| {
            let mut value = 0;
            if SendMessageTimeoutW(
                edit,
                msg,
                w,
                l,
                SMTO_ABORTIFHUNG | SMTO_NOTIMEOUTIFNOTHUNG | SMTO_ERRORONEXIT,
                u32::MAX,
                &mut value,
            ) == 0
            {
                return Err("编辑控件无法响应");
            }
            Ok(value)
        };
        if style & ES_PASSWORD != 0 || send(0xd2, 0, 0)? != 0 {
            return Ok(Some(String::new()));
        }
        let selection = || {
            let (mut a, mut b) = (0u32, 0u32);
            send(
                0xb0,
                &mut a as *mut u32 as usize,
                &mut b as *mut u32 as isize,
            )?;
            Ok::<_, &'static str>((a as usize, b as usize))
        };
        let range = selection()?;
        if range.0 == range.1
            && (target.held || style & ES_READONLY != 0 || IsWindowEnabled(edit) == 0)
        {
            return Ok(Some(String::new()));
        }
        if range.1 < range.0 {
            return Err("选区范围无效");
        }
        material.full = range.0 == range.1;
        let size = send(WM_GETTEXTLENGTH, 0, 0)?;
        // 只读取到选区结尾。支持自动化的长文控件优先按选区读取。
        if !material.full && range.1 - range.0 < range.1 / 2 {
            if let Some(text) = selected_edit_text(edit, range.1 - range.0) {
                if target.valid() && selection()? == range {
                    return Ok(Some(text));
                }
                return Err("文字或选区已变化");
            }
        }
        let needed = if material.full {
            size
        } else {
            size.min(range.1)
        };
        let mut chars = vec![0u16; needed + 1];
        let count = send(WM_GETTEXT, chars.len(), chars.as_mut_ptr() as isize)?;
        if count > needed
            || !target.valid()
            || range != selection()?
            || send(WM_GETTEXTLENGTH, 0, 0)? != size
        {
            return Err("文字或选区已变化");
        }
        let span = if range.0 == range.1 {
            0..count
        } else {
            range.0..range.1
        };
        let slice = chars[..count].get(span).ok_or("无法定位选中文字")?;
        Ok(Some(String::from_utf16(slice).map_err(|_| "文字编码无效")?))
    }
}

fn selected_edit_text(edit: HWND, len: usize) -> Option<String> {
    unsafe {
        let api: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
        let el = api
            .ElementFromHandle(windows::Win32::Foundation::HWND(edit))
            .ok()?;
        let pattern = el
            .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            .ok()?;
        let selection = pattern.GetSelection().ok()?;
        if selection.Length().ok()? != 1 {
            return None;
        }
        let value = selection.GetElement(0).ok()?.GetText(-1).ok()?;
        (value.len() == len).then(|| value.to_string())
    }
}

#[cfg(test)]
pub(super) fn read(target: Target, alive: &AtomicBool, key: u16) -> Result<String, &'static str> {
    let _apartment = Apartment::enter()?;
    read_content(
        target,
        alive,
        key,
        &mut Material::default(),
        &OnceLock::new(),
    )
}
fn read_content(
    target: Target,
    alive: &AtomicBool,
    copy_key: u16,
    material: &mut Material,
    snapshot: &OnceLock<Vec<i32>>,
) -> Result<String, &'static str> {
    unsafe {
        if !target.valid() {
            return Err("取文窗口或插入点已变化");
        }
        if let Some(value) = standard_edit(target, material)? {
            return Ok(value);
        }
        let api: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .map_err(|_| "无法访问焦点控件")?;
        let el = api
            .GetFocusedElement()
            .map_err(|_| "没有可读取的焦点控件")?;
        let released_id = OnceLock::new();
        let matches_press = || {
            snapshot.get().is_none_or(|original| {
                released_id.get_or_init(|| focus_id(&el)).as_ref() == Some(original)
            })
        };
        if !matches_press() {
            return Err("焦点控件已变化");
        }
        if el.CurrentIsPassword().map_or(true, |p| p.as_bool()) {
            return Ok(String::new());
        }
        let same = || {
            alive.load(Ordering::Acquire)
                && target.valid()
                && matches_press()
                && api.GetFocusedElement().is_ok_and(|current| {
                    api.CompareElements(&el, &current)
                        .is_ok_and(|same| same.as_bool())
                })
        };
        let checked = |value| {
            if same() {
                Ok(value)
            } else {
                Err("焦点控件已变化")
            }
        };
        let value = el
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .ok();
        let editable = value
            .as_ref()
            .and_then(|v| v.CurrentIsReadOnly().ok())
            .is_some_and(|b| !b.as_bool());
        let pattern = el
            .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            .ok();
        let mut empty = false;
        let mut object = el
            .CurrentControlType()
            .is_ok_and(|kind| kind == UIA_ImageControlTypeId);
        if let Some(p) = &pattern {
            if p.SupportedTextSelection()
                .is_ok_and(|s| s != SupportedTextSelection_None)
            {
                if let Ok(ranges) = p.GetSelection() {
                    let mut out = String::new();
                    for i in 0..ranges.Length().map_err(|_| "选区读取失败")? {
                        let range = ranges.GetElement(i).map_err(|_| "选区读取失败")?;
                        let text = range
                            .GetText(-1)
                            .map_err(|_| "选中文字读取失败")?
                            .to_string();
                        if text == "\u{fffc}"
                            || (text.is_empty()
                                && range
                                    .CompareEndpoints(
                                        TextPatternRangeEndpoint_Start,
                                        &range,
                                        TextPatternRangeEndpoint_End,
                                    )
                                    .is_ok_and(|n| n != 0))
                        {
                            object = true;
                        } else {
                            out.push_str(&text);
                        }
                    }
                    if !out.is_empty() && !object {
                        return checked(out);
                    }
                    empty = true;
                }
            }
        }
        let doc = pattern.as_ref().and_then(|p| p.DocumentRange().ok());
        let writable = doc
            .as_ref()
            .and_then(|d| d.GetAttributeValue(UIA_IsReadOnlyAttributeId).ok())
            .and_then(|v| bool::try_from(&v).ok())
            == Some(false);
        if !same() {
            return Err("焦点控件已变化");
        }
        if !empty || object {
            // 集成终端可能与普通编辑器共用顶层窗口。用复制专键，避免把中断信号交给运行中的命令。
            let terminal = [
                el.CurrentClassName(),
                el.CurrentAutomationId(),
                el.CurrentName(),
            ]
            .into_iter()
            .flatten()
            .any(|s| {
                let label = s.to_string().to_lowercase();
                label.contains("terminal") || label.contains("xterm") || label.contains("终端")
            });
            let key = if terminal { VK_INSERT } else { copy_key };
            if let Some(s) = copy(target, alive, same, key, material, object)? {
                return checked(s);
            }
            if object {
                return Err("无法读取选中对象");
            }
        }
        if !target.held
            && (editable || writable)
            && el.CurrentIsEnabled().is_ok_and(|v| v.as_bool())
        {
            material.full = true;
            // 空选区必须在读取全文后仍为空，避免读取过程中用户重新选择内容。
            let full = |text| {
                if empty {
                    let ranges = pattern
                        .as_ref()
                        .ok_or("选区已变化")?
                        .GetSelection()
                        .map_err(|_| "选区已变化")?;
                    for i in 0..ranges.Length().map_err(|_| "选区已变化")? {
                        if !ranges
                            .GetElement(i)
                            .and_then(|r| r.GetText(1))
                            .map_err(|_| "选区已变化")?
                            .is_empty()
                        {
                            return Err("选区已变化");
                        }
                    }
                }
                checked(text)
            };
            if let Some(v) = value.and_then(|v| v.CurrentValue().ok()) {
                return full(v.to_string());
            }
            if let Some(s) = doc.and_then(|d| d.GetText(-1).ok()) {
                return full(s.to_string());
            }
        }
        Ok(String::new())
    }
}

// 复制回退仅接受目标进程本次写入的文本或位图。
fn copy(
    target: Target,
    alive: &AtomicBool,
    same: impl Fn() -> bool,
    copy_key: u16,
    material: &mut Material,
    object: bool,
) -> Result<Option<String>, &'static str> {
    static LOCK: Mutex<()> = Mutex::new(());
    unsafe {
        let mut class = [0u16; 128];
        let len = GetClassNameW(target.window as HWND, class.as_mut_ptr(), 128);
        let name = String::from_utf16_lossy(&class[..len.max(0) as usize]);
        if matches!(
            name.as_str(),
            "ConsoleWindowClass" | "CASCADIA_HOSTING_WINDOW_CLASS"
        ) {
            return Ok(None);
        }
        for _ in 0..100 {
            if [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
                .iter()
                .all(|k| GetAsyncKeyState(*k as i32) >= 0)
            {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(5));
        }
        // 在修饰键释放后校验虚拟控件。若碰上另一次复制，交接后重新校验。
        // 不持有剪贴板锁调用第三方自动化提供程序。
        let _lock = loop {
            if !same() {
                return Err("复制目标已改变");
            }
            match LOCK.try_lock() {
                Ok(guard) => break guard,
                Err(std::sync::TryLockError::Poisoned(_)) => return Err("无法读取剪贴板"),
                Err(std::sync::TryLockError::WouldBlock) => {
                    drop(LOCK.lock().map_err(|_| "无法读取剪贴板")?);
                }
            }
        };
        if [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
            .iter()
            .any(|k| GetAsyncKeyState(*k as i32) < 0)
            || !target.valid()
        {
            return Err("快捷键未释放或窗口已切换");
        }
        let before = GetClipboardSequenceNumber();
        let old = OleGetClipboard().or_else(|_| OleGetClipboard()).ok();
        if GetClipboardSequenceNumber() != before {
            return Err("剪贴板已更新");
        }
        let mut events = [INPUT::default(); 4];
        for (i, k) in [VK_CONTROL, copy_key, copy_key, VK_CONTROL]
            .into_iter()
            .enumerate()
        {
            events[i].r#type = INPUT_KEYBOARD;
            events[i].Anonymous.ki = KEYBDINPUT {
                wVk: k,
                dwFlags: (if i >= 2 { KEYEVENTF_KEYUP } else { 0 })
                    | (if k == VK_INSERT {
                        KEYEVENTF_EXTENDEDKEY
                    } else {
                        0
                    }),
                ..Default::default()
            };
        }
        if !alive.load(Ordering::Acquire) || !target.valid() {
            return Err("复制目标已改变");
        }
        let sent = SendInput(4, events.as_ptr(), size_of::<INPUT>() as _);
        if sent != 4 {
            // 部分注入时只补齐尚未释放的按键。
            if sent > 0 {
                let start = if sent == 2 { 2 } else { 3 };
                SendInput(
                    4 - start,
                    events.as_ptr().add(start as usize),
                    size_of::<INPUT>() as _,
                );
            }
            return Err("无法复制选区");
        }
        for _ in 0..50 {
            thread::sleep(std::time::Duration::from_millis(5));
            if GetClipboardSequenceNumber() == before || OpenClipboard(null_mut()) == 0 {
                continue;
            }
            let mut pid = 0;
            let mut owner = 0;
            GetWindowThreadProcessId(target.window as HWND, &mut pid);
            GetWindowThreadProcessId(GetClipboardOwner(), &mut owner);
            if owner == 0 || pid != owner {
                CloseClipboard();
                return Err("剪贴板来源改变");
            }
            // 已确认写入属于本次目标。非文字、读取失败或切换焦点也要走恢复路径。
            let has_text = IsClipboardFormatAvailable(13) != 0;
            let h = if has_text {
                GetClipboardData(13)
            } else {
                null_mut()
            };
            let ptr = if h.is_null() {
                std::ptr::null()
            } else {
                GlobalLock(h) as *const u16
            };
            let value = if ptr.is_null() {
                None
            } else {
                let chars = std::slice::from_raw_parts(ptr, GlobalSize(h) / 2);
                let s = String::from_utf16_lossy(
                    &chars[..chars.iter().position(|c| *c == 0).unwrap_or(chars.len())],
                );
                GlobalUnlock(h);
                Some(s)
            };
            // CF_DIB（设备无关位图）只接受本次复制的原件。
            if target.image
                && (object || value.as_deref().is_none_or(str::is_empty))
                && IsClipboardFormatAvailable(8) != 0
            {
                let raw = GetClipboardData(8);
                if !raw.is_null() {
                    let size = GlobalSize(raw);
                    let data = GlobalLock(raw) as *const u8;
                    if !data.is_null() {
                        material.image = Some(std::slice::from_raw_parts(data, size).to_vec());
                        GlobalUnlock(raw);
                    }
                }
            }
            let seq = GetClipboardSequenceNumber();
            CloseClipboard();
            if let Some(old) = old {
                if GetClipboardSequenceNumber() == seq && OleSetClipboard(&old).is_ok() {
                    let _ = OleFlushClipboard();
                }
            }
            if material.image.is_some() {
                return Ok(Some(String::new()));
            }
            if !has_text {
                return Err("本次复制不是文字");
            }
            return value.map(Some).ok_or("本次复制未能读取文字");
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compresses_padded_bottom_up_and_top_down_without_resizing() {
        let mut raw = vec![0u8; 40];
        raw[0] = 40;
        raw[4] = 1;
        raw[8] = 2;
        raw[12] = 1;
        raw[14] = 24;
        raw.extend_from_slice(&[255, 0, 0, 0, 0, 0, 255, 0]);
        let first = compress_dib(&raw).unwrap();
        raw[8..12].copy_from_slice(&(-2i32).to_le_bytes());
        raw[14] = 32;
        raw[40..].copy_from_slice(&[0, 0, 255, 0, 255, 0, 0, 0]);
        assert_eq!(compress_dib(&raw).unwrap(), first);
        assert!(compress_dib(&raw[..47]).is_none());
        raw[16] = 3;
        assert!(compress_dib(&raw).is_none());
    }
}
