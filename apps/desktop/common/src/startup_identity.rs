//! 本机启动偏好只决定是否请求系统确认，不代替执行审批。
use crate::{workspace, LaunchContext};
use std::{
    ffi::OsStr,
    os::windows::{
        ffi::OsStrExt,
        io::{FromRawHandle, OwnedHandle},
    },
    path::Path,
};
use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_CANCELLED},
    UI::{
        Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW},
        WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONQUESTION, MB_YESNO, SW_SHOWNORMAL},
    },
};

const FILE: &str = "config/desktop-startup.json";
pub fn preferred(data: &Path) -> Result<bool, String> {
    let bytes = match std::fs::read(workspace::safe_path(data, FILE)?) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    value["administrator"]
        .as_bool()
        .ok_or_else(|| "本机启动身份设置无效。".into())
}

pub fn save(data: &Path, administrator: bool) -> Result<(), String> {
    workspace::atomic_json(
        &workspace::safe_path(data, FILE)?,
        &serde_json::json!({
            "administrator":administrator,"fields":{"administrator":"正式启动时请求系统管理员确认"}
        }),
    )
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(Some(0)).collect()
}

// 只接受正式入口已验证的选项。拒绝可能改变参数边界的值。
fn parameters(args: &[String]) -> Result<String, String> {
    let mut parts = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        parts.push(arg.clone());
        match arg.as_str() {
            "--agent-debug" => (),
            "--mode" | "--broadcast" | "--startup-handoff" | "--workspace-handoff" => {
                let value = iter
                    .next()
                    .filter(|v| {
                        !v.is_empty()
                            && !v.ends_with('\\')
                            && !v.contains('"')
                            && !v.chars().any(char::is_control)
                    })
                    .ok_or("桌面启动参数值无效。")?;
                parts.push(format!("\"{value}\""));
            }
            _ => return Err("该启动方式不支持管理员运行。".into()),
        }
    }
    Ok(parts.join(" "))
}

/// 只启动本工作区的正式桌面。返回空值时由调用方继续原启动流程。
pub fn launch(context: &LaunchContext, args: &[String]) -> Result<Option<OwnedHandle>, String> {
    if context.dev
        || context.diagnostic
        || !preferred(&context.data).unwrap_or(false)
        || crate::system_maintenance::elevated()?
        || crate::agent_debug::session_id()? == 0
    {
        return Ok(None);
    }
    let desktop = workspace::safe_path(&context.install, "app/VoiceTerminalDesktop.exe")?;
    let file = wide(desktop.as_os_str());
    let folder = wide(context.installed_program().as_os_str());
    let verb = wide(OsStr::new("runas"));
    let params = wide(OsStr::new(&parameters(args)?));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC | SEE_MASK_NOCLOSEPROCESS,
        lpVerb: verb.as_ptr(),
        lpFile: file.as_ptr(),
        lpDirectory: folder.as_ptr(),
        lpParameters: params.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        let error = unsafe { GetLastError() };
        if error != ERROR_CANCELLED {
            return Err(format!(
                "管理员启动失败：{}",
                std::io::Error::from_raw_os_error(error as i32)
            ));
        }
        let title = wide(OsStr::new("语音终端 · 启动身份"));
        let message = wide(OsStr::new(
            "已取消管理员授权。本次以普通权限启动吗？\n选择“否”将退出。下次启动偏好保持不变。",
        ));
        return if unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                message.as_ptr(),
                title.as_ptr(),
                MB_YESNO | MB_ICONQUESTION,
            )
        } == IDYES
        {
            Ok(None)
        } else {
            Err("已取消本次桌面启动。".into())
        };
    }
    if info.hProcess.is_null() {
        return Err("未取得桌面进程回执，请检查运行状态。".into());
    }
    Ok(Some(unsafe { OwnedHandle::from_raw_handle(info.hProcess) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn startup_identity_preserves_debug_and_handoff() {
        assert_eq!(
            parameters(&[
                "--agent-debug".into(),
                "--startup-handoff".into(),
                "abc".into()
            ])
            .unwrap(),
            "--agent-debug --startup-handoff \"abc\""
        );
        for flag in [
            "--exit",
            "--agent-stdio",
            "--dev",
            "--install-package",
            "--workspace-task",
        ] {
            assert!(parameters(&[flag.into()]).is_err());
        }
        assert!(parameters(&["--workspace-handoff".into(), "bad\"arg".into()]).is_err());
    }
    #[test]
    fn startup_identity_defaults_off() {
        let root = std::env::temp_dir().join(workspace::new_id());
        assert!(!preferred(&root).unwrap());
        for value in [true, false] {
            save(&root, value).unwrap();
            assert_eq!(preferred(&root).unwrap(), value);
        }
        std::fs::remove_file(root.join(FILE)).unwrap();
        std::fs::remove_dir(root.join("config")).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
