//! 单次窗口前置。独立进程仅接受两个数字标识和到期时间，不启动设备通道。
use std::{
    ffi::OsStr,
    os::windows::{
        ffi::OsStrExt,
        io::{FromRawHandle, OwnedHandle},
    },
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_CANCELLED, HWND, WAIT_OBJECT_0},
    System::{
        SystemInformation::GetTickCount64,
        Threading::{GetExitCodeProcess, WaitForSingleObject},
    },
    UI::{
        Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW},
        WindowsAndMessaging::{
            GetAncestor, GetForegroundWindow, IsWindowVisible, MessageBoxW, SetForegroundWindow,
            GA_ROOT, IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_SETFOREGROUND, MB_YESNO,
            SW_SHOWNORMAL,
        },
    },
};

const MODE: &str = "--confirm-focus-once";
fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(Some(0)).collect()
}
fn now() -> u64 {
    unsafe { GetTickCount64() }
}
fn identity(id: usize, pid: u32) -> Option<serde_json::Value> {
    crate::native_screen::require_interactive_desktop().ok()?;
    let hwnd = id as HWND;
    if id == 0
        || pid == 0
        || unsafe { IsWindowVisible(hwnd) == 0 || GetAncestor(hwnd, GA_ROOT) != hwnd }
    {
        return None;
    }
    let info = crate::native_screen::window_identity(hwnd).ok()?;
    (info["processId"] == pid && info["executablePath"].is_string()).then_some(info)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    window_id: usize, // window_id（窗口编号）
    process_id: u32,  // process_id（进程编号）
}
pub(crate) fn request(
    args: &serde_json::Value,
    timeout: Duration,
    assist: &mut Option<crate::system_maintenance::WindowSession>,
) -> Result<&'static str, String> {
    let Target {
        window_id: id,
        process_id: pid,
    } = serde_json::from_value(args.clone()).map_err(|_| "窗口前置参数无效")?;
    let pending = assist.take(); // 接受一次具体请求即消耗待用辅助，失效或已在前台也不跨任务保留。
    let Some(info) = identity(id, pid) else {
        return Ok("窗口已失效");
    };
    if info["foreground"] == true {
        return Ok("已在前台");
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if exe.file_name() != Some(OsStr::new("VoiceTerminalDesktop.exe")) {
        return Ok("执行端不支持");
    }
    let deadline = now() + timeout.as_millis().min(60000) as u64;
    if let Some(session) = pending {
        let result = session.focus(id, pid, deadline, timeout);
        return Ok(outcome(result.unwrap_or_default(), id, pid));
    }
    let file = wide(exe.as_os_str());
    let dir = wide(exe.parent().ok_or("无法确认安装目录")?.as_os_str());
    let verb = wide(OsStr::new("runas"));
    let params = wide(OsStr::new(&format!("{MODE} {id} {pid} {deadline}")));
    let mut launch = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC | SEE_MASK_NOCLOSEPROCESS,
        lpVerb: verb.as_ptr(),
        lpFile: file.as_ptr(),
        lpDirectory: dir.as_ptr(),
        lpParameters: params.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    // 所有字符串保留到系统调用返回。只等待这一个子进程，取消时不降级重试。
    unsafe {
        if ShellExecuteExW(&mut launch) == 0 {
            return Ok(if GetLastError() == ERROR_CANCELLED {
                "系统授权已取消"
            } else {
                "授权启动失败"
            });
        }
        if launch.hProcess.is_null() {
            return Ok("结果未知");
        }
        let _handle = OwnedHandle::from_raw_handle(launch.hProcess);
        let mut code = 0;
        if WaitForSingleObject(launch.hProcess, deadline.saturating_sub(now()) as u32 + 500)
            != WAIT_OBJECT_0
            || GetExitCodeProcess(launch.hProcess, &mut code) == 0
        {
            return Ok("结果未知");
        }
        Ok(outcome(code, id, pid))
    }
}

fn outcome(code: u32, id: usize, pid: u32) -> &'static str {
    unsafe {
        match code {
            41 if GetForegroundWindow() == id as HWND && identity(id, pid).is_some() => {
                "已确认前置"
            }
            41 | 42 => "未确认前置",
            43 => "本机拒绝",
            44 => "窗口已失效",
            45 => "授权超时",
            46 => "未获得管理员权限",
            _ => "结果未知",
        }
    }
}

pub fn dispatch() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()?.as_os_str() != OsStr::new(MODE) {
        return None;
    }
    let mut number = || args.next()?.to_str()?.parse::<u64>().ok();
    let values = (number(), number(), number());
    let (Some(id), Some(pid), Some(deadline)) = values else {
        return Some(44);
    };
    if args.next().is_some() || pid > u32::MAX as u64 || id > isize::MAX as u64 {
        return Some(44);
    }
    confirm(id as usize, pid as u32, deadline)
}

// 仅在独立提权进程内运行。每个目标都须由本机用户确认。
pub(crate) fn confirm(id: usize, pid: u32, deadline: u64) -> Option<i32> {
    if !matches!(crate::system_maintenance::elevated(), Ok(true)) {
        return Some(46);
    }
    if deadline <= now() || deadline > now() + 60000 {
        return Some(45);
    }
    let Some(before) = identity(id, pid) else {
        return Some(44);
    };
    let Some(path) = before["executablePath"].as_str() else {
        return Some(44);
    };
    // 独立确认进程到期关闭未答对话框，避免遗留管理员进程。
    let (done, wait) = std::sync::mpsc::channel::<()>();
    if std::thread::Builder::new()
        .spawn(move || {
            let remaining = Duration::from_millis(deadline.saturating_sub(now()));
            if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = wait.recv_timeout(remaining) {
                std::process::exit(45);
            }
        })
        .is_err()
    {
        return Some(46);
    }
    let message=wide(OsStr::new(&format!("仅将以下窗口切到前台一次。不会输入内容或授予后续控制权限。\n进程编号 {pid}，窗口编号 {id}\n程序路径 {path}\n\n是否允许？")));
    let title = wide(OsStr::new("语音助手 · 单次窗口授权"));
    if unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2 | MB_SETFOREGROUND,
        )
    } != IDYES
    {
        return Some(43);
    }
    if now() >= deadline {
        return Some(45);
    }
    drop(done);
    let Some(after) = identity(id, pid) else {
        return Some(44);
    };
    if ["className", "executablePath", "title"]
        .iter()
        .any(|k| before[*k] != after[*k])
    {
        return Some(44);
    }
    if now() >= deadline {
        return Some(45);
    }
    let hwnd = id as HWND;
    Some(
        if unsafe { SetForegroundWindow(hwnd) != 0 && GetForegroundWindow() == hwnd } {
            41
        } else {
            42
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_untrusted_fields_and_invalid_targets_before_launch() {
        let invalid = serde_json::json!({"window_id":0,"process_id":0});
        assert_eq!(
            request(&invalid, Duration::from_secs(1), &mut None).unwrap(),
            "窗口已失效"
        );
        for value in [
            serde_json::json!({"window_id":1,"process_id":1,"command":"bad"}),
            serde_json::json!({"window_id":"1","process_id":1}),
            serde_json::json!({"window_id":1,"process_id":-1}),
        ] {
            assert!(request(&value, Duration::from_secs(1), &mut None).is_err());
        }
    }
}
