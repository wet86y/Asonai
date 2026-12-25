//! 同一登录会话内的一次性共享材料。页面只传递票据；读取、断连或超时均释放内核对象。
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::{copy_nonoverlapping, null},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_ALREADY_EXISTS, INVALID_HANDLE_VALUE, WAIT_TIMEOUT},
    System::{
        Memory::*,
        Threading::{CreateEventW, WaitForSingleObject},
    },
};

pub(super) struct Material {
    _mapping: OwnedHandle,
    consumed: OwnedHandle,
    pub(super) ticket: Value,
}

fn new_handle(handle: windows_sys::Win32::Foundation::HANDLE) -> Result<OwnedHandle, String> {
    if handle.is_null() {
        return Err(format!(
            "创建框选材料失败：{}",
            std::io::Error::last_os_error()
        ));
    }
    let existed = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    if existed {
        return Err("框选材料编号冲突。".into());
    }
    Ok(handle)
}

pub(super) fn encode(id: &str, conversation_id: &str, generation: u64, packet: impl serde::Serialize)
    -> Result<Vec<u8>, String> {
    #[derive(serde::Serialize)]
    struct Envelope<'a, T> {
        id: &'a str,
        conversation_id: &'a str,
        generation: u64,
        packet: T,
    }
    serde_json::to_vec(&Envelope { id, conversation_id, generation, packet })
        .map_err(|error| error.to_string())
}

impl Material {
    pub(super) fn create(
        id: &str,
        conversation: &str,
        generation: u64,
        packet: impl serde::Serialize,
    ) -> Result<Self, String> {
        let bytes = encode(id, conversation, generation, packet)?;
        if bytes.len() > 16 * 1024 * 1024 {
            return Err("本次框选图片超过材料容量。".into());
        }
        let key: String = rand::random::<[u8; 16]>()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let prefix = format!(r"Local\VoxLock.Region.{key}");
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<_>>();
        let consumed = new_handle(unsafe {
            CreateEventW(null(), 1, 0, wide(&format!("{prefix}.read")).as_ptr())
        })?;
        let mapping = new_handle(unsafe {
            CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                null(),
                PAGE_READWRITE,
                0,
                bytes.len() as u32,
                wide(&prefix).as_ptr(),
            )
        })?;
        let view =
            unsafe { MapViewOfFile(mapping.as_raw_handle(), FILE_MAP_WRITE, 0, 0, bytes.len()) };
        if view.Value.is_null() {
            return Err("无法映射框选材料。".into());
        }
        unsafe {
            copy_nonoverlapping(bytes.as_ptr(), view.Value.cast::<u8>(), bytes.len());
            UnmapViewOfFile(view);
        }
        Ok(Self {
            _mapping: mapping,
            consumed,
            ticket: json!({"key":key,"bytes":bytes.len(),
            "sha256":format!("{:x}",Sha256::digest(&bytes))}),
        })
    }

    pub(super) fn wait(self, alive: &AtomicBool) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while alive.load(Ordering::Acquire) && Instant::now() < deadline {
            if unsafe { WaitForSingleObject(self.consumed.as_raw_handle(), 200) } != WAIT_TIMEOUT {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "使用本仓库的正式解释器验证跨进程读取和消费回执"]
    fn region_selection_shared_material_reaches_python() {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let image = |role| {
            json!({"role":role,"width":2,"height":2,"mime_type":"image/png",
            "base64":"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGPUtXZnYGBgYgADAAhEALOyJlqGAAAAAElFTkSuQmCC"})
        };
        let material=Material::create("aff-1","fixture",2,json!({"monitor_id":"fixture","monitor_bounds":[0,0,2,2],
            "crop_rect":[0,0,2,2],"captured_at":1730000000.0,"windows":[],"attachments":[image("global"),image("local")]})).unwrap();
        let payload = json!({"stage":"images","generation":2,"id":"aff-1","conversation_id":"fixture","material":material.ticket});
        let reader=std::process::Command::new(root.join(".local/runtimes/python/python.exe"))
            .args(["-I","-B","-c", "import sys,json;sys.path.insert(0,sys.argv[1]);from voice_terminal.server.region_selection import read_material;p=read_material(json.loads(sys.argv[2]));assert p['capture_id']=='aff-1' and len(p['attachments'])==2"])
            .arg(&root).arg(payload.to_string()).creation_flags(0x08000000).output().unwrap();
        assert!(
            reader.status.success(),
            "{}",
            String::from_utf8_lossy(&reader.stderr)
        );
        assert_eq!(
            unsafe { WaitForSingleObject(material.consumed.as_raw_handle(), 0) },
            WAIT_OBJECT_0
        );
        let name: Vec<u16> = format!(
            r"Local\VoxLock.Region.{}",
            material.ticket["key"].as_str().unwrap()
        )
        .encode_utf16()
        .chain([0])
        .collect();
        drop(material);
        assert!(unsafe { OpenFileMappingW(FILE_MAP_READ, 0, name.as_ptr()) }.is_null());
    }
}
