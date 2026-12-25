//! 主动框选材料。全局图与选区原图来自同一帧，关联窗口仅保留供模型使用的文字资料。
use super::*;
use serde_json::{json, Value};
use windows_sys::Win32::{
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS},
    System::Threading::GetCurrentProcessId,
    UI::WindowsAndMessaging::{
        GetTopWindow, GetWindow, GetWindowDisplayAffinity, IsWindowVisible,
        SetWindowDisplayAffinity, GW_HWNDNEXT, WDA_EXCLUDEFROMCAPTURE,
    },
};

type Rect = [i32; 4];

fn intersection(a: Rect, b: Rect) -> Option<Rect> {
    let r = [
        a[0].max(b[0]),
        a[1].max(b[1]),
        a[2].min(b[2]),
        a[3].min(b[3]),
    ];
    (r[0] < r[2] && r[1] < r[3]).then_some(r)
}

// 从尚可见的区域扣除前面窗口实际占用的矩形，避免大窗口在遮挡后仍被判为主目标。
fn cover(uncovered: &mut Vec<Rect>, bounds: Rect) -> i64 {
    let mut next = Vec::new();
    let mut area = 0;
    for r in uncovered.drain(..) {
        if let Some([l, t, x, y]) = intersection(r, bounds) {
            area += i64::from(x - l) * i64::from(y - t);
            for part in [
                [r[0], r[1], r[2], t],
                [r[0], y, r[2], r[3]],
                [r[0], t, l, y],
                [x, t, r[2], y],
            ] {
                if part[0] < part[2] && part[1] < part[3] {
                    next.push(part);
                }
            }
        } else {
            next.push(r);
        }
    }
    *uncovered = next;
    area
}

fn visible_windows(region: Rect, exclude: &[usize]) -> Vec<Value> {
    let mut results = Vec::new();
    let mut uncovered = vec![region];
    let mut hwnd = unsafe { GetTopWindow(null_mut()) };
    let mut seen = std::collections::HashSet::new();
    while !hwnd.is_null() && !uncovered.is_empty() && seen.insert(hwnd as usize) {
        let current = hwnd;
        hwnd = unsafe { GetWindow(current, GW_HWNDNEXT) };
        let mut pid = 0;
        let mut rect = RECT::default();
        let mut cloaked = 0u32;
        unsafe {
            GetWindowThreadProcessId(current, &mut pid);
            if IsWindowVisible(current) == 0
                || IsIconic(current) != 0
                || exclude.contains(&(current as usize))
            {
                continue;
            }
            if pid == GetCurrentProcessId() {
                let mut class = [0u16; 64];
                let size = GetClassNameW(current, class.as_mut_ptr(), 64).max(0) as usize;
                if matches!(
                    String::from_utf16_lossy(&class[..size]).as_str(),
                    "VoiceTerminalRegionSelection" | "VoiceTerminalCaptureCorner"
                ) {
                    continue;
                }
            }
            DwmGetWindowAttribute(
                current,
                DWMWA_CLOAKED as u32,
                (&mut cloaked as *mut u32).cast(),
                4,
            );
            if cloaked != 0 {
                continue;
            }
            if DwmGetWindowAttribute(
                current,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                (&mut rect as *mut RECT).cast(),
                size_of::<RECT>() as u32,
            ) < 0
                && GetWindowRect(current, &mut rect) == 0
            {
                continue;
            }
        }
        let bounds = [rect.left, rect.top, rect.right, rect.bottom];
        let Some(overlap) = intersection(region, bounds) else {
            continue;
        };
        let area = cover(&mut uncovered, bounds);
        if area == 0 {
            continue;
        }
        let Ok(mut identity) = window_identity(current) else {
            continue;
        };
        if matches!(identity["className"].as_str(), Some("Progman" | "WorkerW")) {
            continue;
        }
        identity["intersection"] = json!(overlap);
        identity["visible_pixels"] = json!(area);
        results.push(identity);
    }
    results.sort_by_key(|row| std::cmp::Reverse(row["visible_pixels"].as_i64().unwrap_or(0)));
    results
}

fn attachment(role: &str, mime: &str, w: i32, h: i32, raw: Vec<u8>) -> Result<Value, String> {
    if raw.len() > 5 * 1024 * 1024 {
        return Err("选区图超过附件容量，请缩小选区。".into());
    }
    Ok(json!({"role":role,"mime_type":mime,"width":w,"height":h,
        "base64":base64::engine::general_purpose::STANDARD.encode(raw)}))
}

/// region（选区）与 bounds（显示器边界）均使用虚拟桌面物理像素，右下边界不含在内。
pub fn capture_selection(
    runtime: &ScreenCaptureRuntime,
    exclude: &[usize],
    monitor_id: &str,
    bounds: Rect,
    region: Rect,
    max_edge: i32,
) -> Result<Value, String> {
    let _dpi = observation_dpi_scope()?;
    require_interactive_desktop()?;
    if bound_monitor(Some(monitor_id))?.0 != bounds || intersection(region, bounds) != Some(region)
    {
        return Err("显示布局已变化，请重新框选。".into());
    }
    capture_frame(
        runtime,
        exclude,
        monitor_id,
        bounds,
        region,
        max_edge,
    )
}

pub(super) fn capture_frame(
    runtime: &ScreenCaptureRuntime,
    exclude: &[usize],
    monitor_id: &str,
    bounds: Rect,
    region: Rect,
    max_edge: i32,
) -> Result<Value, String> {
    let [mx, my, r, b] = bounds;
    let (w, h) = (r - mx, b - my);
    if i64::from(w) * i64::from(h) > 64_000_000 {
        return Err("当前显示器超过采集容量。".into());
    }
    let windows = visible_windows(region, exclude);
    let pixels = {
        // 只串行临时排除悬浮窗和复制像素，图片编码在锁外完成。
        static EXCLUSION: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _lock = EXCLUSION.lock().map_err(|_| "截图排除状态不可用")?;
        let _excluded = ExcludedWindows::apply(exclude)?;
        ScreenPixels::capture(mx, my, w, h)?
    };
    let captured_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs_f64();
    let _graphics = runtime.graphics()?;
    let frame = Bitmap::from_pixels(w, h, pixels.address.cast())?;
    let [l, t, x, y] = [
        region[0] - mx,
        region[1] - my,
        region[2] - mx,
        region[3] - my,
    ];
    let local = frame.crop(l, t, x - l, y - t)?;
    let mut encoded = local.encode(&PNG, None)?;
    let mut mime = "image/png";
    if encoded.len() > 4 * 1024 * 1024 {
        encoded = local.encode(&JPEG, None)?;
        mime = "image/jpeg";
    }
    let local = attachment("local", mime, x - l, y - t, encoded)?;
    // 局部原图已编码。只在供定位的全局缩略图上标框。
    let scale = (f64::from(max_edge.clamp(1280, 4096)) / f64::from(w.max(h))).min(1.);
    let (gw, gh) = (
        (f64::from(w) * scale).round().max(1.) as i32,
        (f64::from(h) * scale).round().max(1.) as i32,
    );
    let global = frame.resize(gw, gh)?;
    let sx = |v: i32| ((f64::from(v) * scale).round() as i32).clamp(0, gw - 1);
    let sy = |v: i32| ((f64::from(v) * scale).round() as i32).clamp(0, gh - 1);
    let (gl, gt, gr, gb) = (sx(l), sy(t), sx(x - 1), sy(y - 1));
    let [red, green, blue] = crate::capture_indicator::render::accent();
    let color = u32::from_be_bytes([255, red, green, blue]);
    for px in gl..=gr {
        for py in [gt, gb] {
            unsafe {
                windows_sys::Win32::Graphics::GdiPlus::GdipBitmapSetPixel(global.0, px, py, color);
            }
        }
    }
    for py in gt..=gb {
        for px in [gl, gr] {
            unsafe {
                windows_sys::Win32::Graphics::GdiPlus::GdipBitmapSetPixel(global.0, px, py, color);
            }
        }
    }
    let images = vec![
        attachment("global", "image/jpeg", gw, gh, global.encode(&JPEG, None)?)?,
        local,
    ];
    Ok(json!({"monitor_id":monitor_id,"monitor_bounds":bounds,"crop_rect":region,
        "captured_at":captured_at,"windows":windows,"attachments":images}))
}

struct ExcludedWindows(Vec<(usize, u32)>);

impl ExcludedWindows {
    fn apply(handles: &[usize]) -> Result<Self, String> {
        let mut guard = Self(Vec::new());
        for &handle in handles {
            let hwnd = handle as windows_sys::Win32::Foundation::HWND;
            if unsafe { IsWindowVisible(hwnd) } == 0 {
                continue;
            }
            let mut old = 0;
            // 非分层的本产品窗口以默认亲和性创建；系统仅保证对分层窗口可读回。
            unsafe {
                GetWindowDisplayAffinity(hwnd, &mut old);
            }
            if old != WDA_EXCLUDEFROMCAPTURE {
                crate::capture_indicator::render::win(
                    unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) },
                    "排除悬浮窗",
                )?;
                guard.0.push((handle, old));
            }
        }
        if !guard.0.is_empty() {
            unsafe {
                windows_sys::Win32::Graphics::Dwm::DwmFlush();
            }
        }
        Ok(guard)
    }
}
impl Drop for ExcludedWindows {
    fn drop(&mut self) {
        for &(handle, value) in &self.0 {
            unsafe {
                SetWindowDisplayAffinity(handle as _, value);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selection_window_coverage_respects_occlusion_and_negative_coordinates() {
        let mut uncovered = vec![[-100, 0, 100, 100]];
        assert_eq!(cover(&mut uncovered, [-20, 20, 20, 80]), 2400);
        assert_eq!(cover(&mut uncovered, [-100, 0, 0, 100]), 8800);
        assert_eq!(cover(&mut uncovered, [-50, 0, 100, 100]), 8800);
        assert!(uncovered.is_empty());
    }
}
