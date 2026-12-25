//! CUA（电脑控制）仅从当前安装根目录加载。每代独占子进程、继承管道及应用和窗口引用。
use super::{Pipe, MAX_RESPONSE};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::Read,
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};
use windows_sys::Win32::System::Registry::{
    RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_SUBKEY_WOW6464KEY,
};

const LOCK: &str = include_str!("../../../../config/dsh/cua-windows.lock.json");
const ENTRY: &str = "dsh-cua-windows.exe";
const MANIFEST: &str = "cua-helper.json";
pub(crate) const HELPER: &str = "tools/dsh-cua/win-x64/dsh-cua-windows.exe";
const COMPONENT: &str = "tools/dsh-cua/win-x64";

// net48（微软传统桌面框架）由 Windows 管理，未就绪时不得触发系统安装或下载。
fn framework_ready() -> bool {
    let key: Vec<_> = r"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full"
        .encode_utf16()
        .chain([0])
        .collect();
    let value: Vec<_> = "Release".encode_utf16().chain([0]).collect();
    let mut release = 0_u32;
    let mut size = 4;
    let result = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_DWORD | RRF_SUBKEY_WOW6464KEY,
            std::ptr::null_mut(),
            (&mut release as *mut u32).cast(),
            &mut size,
        )
    };
    result == 0 && size == 4 && release >= 528040
}

fn installed_root(helper: &Path) -> Option<PathBuf> {
    let suffix = Path::new(HELPER);
    helper.is_absolute().then_some(())?;
    if !helper.ends_with(suffix) {
        return None;
    }
    helper
        .ancestors()
        .nth(suffix.components().count())
        .map(Path::to_owned)
}

fn guard(path: &Path, directory: bool) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "未安装原生电脑控制组件。")?;
    if crate::workspace::metadata_reparse(&metadata)
        || (directory && !metadata.is_dir())
        || (!directory && !metadata.is_file())
    {
        return Err("原生电脑控制目录或文件类型不符合要求。".into());
    }
    Ok(())
}

fn validate_file(path: &Path, expected: &str, held: &mut Vec<File>) -> Result<Vec<u8>, String> {
    guard(path, false)?;
    // FILE_SHARE_READ（仅共享读取）持续到进程退出，阻止已核验程序和延迟装载的依赖被替换。
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(path)
        .map_err(|_| "无法锁定原生组件文件。")?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_RESPONSE as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取原生组件文件。")?;
    if bytes.len() > MAX_RESPONSE || format!("{:x}", Sha256::digest(&bytes)) != expected {
        return Err("原生电脑控制组件摘要不符，相关操作已隔离。".into());
    }
    held.push(file);
    Ok(bytes)
}

fn verify(root: &Path) -> Result<(PathBuf, String, Vec<File>), String> {
    guard(root, true)?;
    let mut dir = root.to_owned();
    for segment in Path::new(COMPONENT).components() {
        dir.push(segment);
        guard(&dir, true)?;
    }
    let lock: Value = serde_json::from_str(LOCK).map_err(|_| "原生组件来源锁无效。")?;
    let mut held = vec![];
    let manifest = validate_file(
        &dir.join(MANIFEST),
        lock["manifest_sha256"]
            .as_str()
            .ok_or("缺少原生组件清单摘要。")?,
        &mut held,
    )?;
    let data: Value = serde_json::from_slice(&manifest).map_err(|_| "原生组件清单无效。")?;
    let files = data["files"].as_object().ok_or("原生组件文件表缺失。")?;
    let mut pending = vec![dir.clone()];
    let mut count = 0;
    while let Some(folder) = pending.pop() {
        for entry in fs::read_dir(&folder).map_err(|_| "原生组件目录不可读。")? {
            let path = entry.map_err(|_| "原生组件目录内容失效。")?.path();
            if path == dir.join(MANIFEST) {
                continue;
            }
            let relative = path
                .strip_prefix(&dir)
                .map_err(|_| "原生组件路径越界。")?
                .to_str()
                .ok_or("原生组件路径无效。")?
                .replace('\\', "/");
            if let Some(expected) = files.get(&relative).and_then(Value::as_str) {
                validate_file(&path, expected, &mut held)?;
                count += 1;
            } else if files
                .keys()
                .any(|name| name.starts_with(&format!("{relative}/")))
            {
                guard(&path, true)?;
                pending.push(path);
            } else {
                return Err("原生组件目录含未知文件。".into());
            }
        }
    }
    if count != files.len() || data["commit"] != lock["commit"] {
        return Err("原生电脑控制组件文件不完整或来源不符。".into());
    }
    let digest = files
        .get(ENTRY)
        .and_then(Value::as_str)
        .ok_or("缺少原生程序。")?;
    Ok((dir, digest.to_owned(), held))
}

struct Instance {
    pipe: Pipe,
    readiness: Option<super::readiness::Client>,
    // 保持文件只读锁，防止核验和装载之间被更换。
    _files: Vec<File>,
    observed: HashSet<u64>,
}

impl Drop for Instance {
    fn drop(&mut self) {
        self.pipe.graceful_stop();
    }
}

pub(crate) struct Computer {
    root: Option<PathBuf>,
    session: u32,
    child: Option<Instance>,

}

fn refusal(id: &str, message: &str) -> Value {
    json!({"protocol_version":1,"request_id":id,"ok":false,
        "error":{"code":"CUA_UNAVAILABLE","message":message},"outcome_unknown":false})
}

fn native_background(op: &str, args: &Value) -> bool {
    let request = &args["request"];
    if request["hardware"] == true || args["focusFallback"] == true {
        return false;
    }
    match op {
        "key" | "scroll" | "windowControl" => true,
        "type" => request["elementId"].as_str().is_some_and(|id| !id.is_empty()),
        "click" | "move" => request["selectionMode"].as_str().is_none_or(str::is_empty),
        "invokePattern" => matches!(
            request["pattern"].as_str(),
            Some(
                "invoke"
                    | "toggle"
                    | "expand"
                    | "collapse"
                    | "select"
                    | "addToSelection"
                    | "removeFromSelection"
                    | "scrollIntoView"
                    | "setValue"
                    | "setRangeValue" | "scroll_percent" | "transform_move" | "transform_resize" | "transform_rotate"
            )
        ),
        _ => false,
    }
}

fn tree_hash(elements: &[Value]) -> Result<String, String> {
    let mut material = Sha256::new();
    for (n, item) in elements.iter().enumerate() {
        if n > 0 {
            material.update(b";");
        }
        for field in ["elementId", "controlType", "name"] {
            material.update(item[field].as_str().ok_or("原生控件字段缺失。")?.as_bytes());
            material.update(b"|");
        }
        for (index, field) in ["x", "y", "width", "height"].iter().enumerate() {
            if index > 0 {
                material.update(b",");
            }
            material.update(
                item["rect"][*field]
                    .as_i64()
                    .ok_or("控件坐标无效。")?
                    .to_string()
                    .as_bytes(),
            );
        }
    }
    Ok(format!("{:x}", material.finalize()))
}

impl Computer {
    pub(crate) fn new(helper: &Path, session: u32) -> Self {
        // 按首次派发创建，避免脚本工作进程或过期预热线程另起普通实例。
        Self { root: installed_root(helper), session, child: None }
    }

    #[cfg(feature="ssh-device")]
    pub(crate) fn feedback_frame(&self, args: &Value) -> Result<Value, String> {
        let root = self.root.as_ref().ok_or("未安装原生组件")?;
        crate::native_screen::capture_window(&Default::default(), &root.join("tmp"), args)
    }

    pub(super) fn has_installation(&self) -> bool {
        self.root.is_some()
    }

    pub(crate) fn stop(&mut self) {
        self.child.take();
    }

    pub(super) fn readiness(&self) -> Option<super::readiness::Client> {
        self.child.as_ref().filter(|c| !c.pipe.failed && c.pipe.readiness_handles.is_none())?.readiness.clone()
    }

    fn spawn(root: &Path, session: u32) -> Result<Instance, String> {
        if !framework_ready() {
            return Err("系统 .NET Framework 4.8（桌面运行环境）未就绪，已停用新版电脑控制。".into());
        }
        let (dir, digest, files) = verify(root)?;
        let mut command = Command::new(dir.join(ENTRY));
        command
            .current_dir(&dir)
            .arg("--private")
            .arg(digest)
            .arg(session.to_string())
            .arg(uuid::Uuid::new_v4().simple().to_string());
        let mut pipe = Pipe::spawn(command)?;
        pipe.native = true;
        let readiness = super::readiness::Client::connect(&pipe.child).ok().map(|(client, handles)| {
            pipe.readiness_handles = Some(handles);
            client
        });
        Ok(Instance {
            pipe,
            readiness,
            _files: files,
            observed: HashSet::new(),
        })
    }

    fn connect(&mut self, budget: Duration) -> Result<&mut Instance, String> {
        if self.child.as_ref().is_some_and(|child| child.pipe.failed) {
            self.stop();
        }
        if self.child.is_none() {
            let root = self.root.as_deref().ok_or("当前工作区没有已安装的电脑控制组件。")?;
            if budget.is_zero() { return Err("原生控制等待超时，未派发。".into()); }
            self.child = Some(Self::spawn(root, self.session)?);
        }
        self.child.as_mut().ok_or("原生电脑控制组件未就绪。".into())
    }

    pub(crate) fn route(
        &mut self,
        id: &str,
        op: &str,
        args: &Value,
        timeout: Duration,
    ) -> Option<Result<Value, String>> {
        let start = Instant::now();
        if crate::device_privilege::is_readiness_query(op, args) {
            // 独立通道缺失或参数不完整也绝不经动作管道补发。
            return Some(Ok(json!({"protocol_version":1,"request_id":id,"ok":true,
                "result":{"generation":args["generation"],"value":"unavailable"}})));
        }
        if op.starts_with("cua.") || op=="desktop.execute" {
            if op == "cua.health" && !args.as_object().is_some_and(|a| a.is_empty()) {
                return Some(Ok(refusal(id, "健康检查不接受操作参数。")));
            }
            let child = match self.connect(timeout.saturating_sub(start.elapsed())) {
                Ok(child) => child,
                Err(reason) => return Some(Ok(refusal(id, &reason))),
            };
            let response = child.pipe.exchange(id, op, args, timeout.saturating_sub(start.elapsed()));
            if let Ok(reply) = &response {
                let observed = match op {
                    "cua.visual" if reply["ok"] == true => args["windowId"].as_u64(),
                    "cua.probe" if reply["result"]["condition"] == "window" => reply["result"]["target"]["windowId"].as_u64(),
                    _ => None,
                };
                if let Some(window) = observed {
                    if child.observed.len() >= 64 { child.observed.clear(); }
                    child.observed.insert(window);
                }
            }
            return Some(response);
        }
        if matches!(op, "click" | "key" | "move" | "scroll" | "type")
            && (args["request"]["hardware"] == true || args["focusFallback"] == true)
        {
            return Some(Ok(refusal(id, "系统输入仅接受已核准的专用操作。")));
        }
        if matches!(op,"apps"|"windows"|"health"|"material.metadata"|"clipboard"|"process"|"notify") {
            let child = match self.connect(timeout.saturating_sub(start.elapsed())) {
                Ok(child) => child,
                Err(reason) => return Some(Ok(refusal(id, &reason))),
            };
            let result = child
                .pipe
                .exchange(id, op, args, timeout.saturating_sub(start.elapsed()));
            return Some(result);
        }
        if op == "tree" {
            let child = match self.connect(timeout.saturating_sub(start.elapsed())) {
                Ok(child) => child,
                Err(reason) => return Some(Ok(refusal(id, &reason))),
            };
            return Some(Self::observe(child, id, args, start, timeout));
        }
        let read = matches!(op, "readText" | "readTable");
        if read || native_background(op, args) {
            let Some(child) = self.child.as_mut() else {
                return Some(Ok(refusal(id, "原生执行器已换代，请重新观察。")));
            };
            let target = if read { args } else { &args["request"] };
            let Some(window) = target["windowId"].as_u64() else {
                return Some(Ok(refusal(id, "缺少已确认的窗口。")));
            };
            if child.observed.contains(&window) {
                // 进入原生派发后，任何失败或超时都沿原编号返回，绝不以另一实现重放。
                return Some(child.pipe.exchange(
                    id,
                    op,
                    args,
                    timeout.saturating_sub(start.elapsed()),
                ));
            }
            return Some(Ok(refusal(id, "窗口未在当前原生执行器观察，请重新观察。")));
        }
        if matches!(op, "key" | "scroll" | "windowControl" | "type" | "click" | "move" | "invokePattern") {
            return Some(Ok(refusal(id, "原生执行器拒绝了不支持的操作。")));
        }
        None
    }

    fn observe(
        child: &mut Instance,
        id: &str,
        args: &Value,
        start: Instant,
        timeout: Duration,
    ) -> Result<Value, String> {
        let handle = args["target"]["windowId"].as_u64().ok_or("结构观察需要明确的窗口")?;
        child.observed.remove(&handle);
        #[cfg(feature = "ssh-device")]
        let mut snapshot = crate::native_screen::observation_identity(handle)?;
        #[cfg(not(feature = "ssh-device"))]
        let mut snapshot: Value = Err::<Value,String>("当前原生组件不支持窗口观察".into())?;
        let mut native_args = snapshot.clone();
        for name in ["showDiff", "maxDepth", "maxElements"] {
            if !args[name].is_null() {
                native_args[name] = args[name].clone();
            }
        }
        let mut output = child.pipe.exchange(id, "tree", &native_args, timeout.saturating_sub(start.elapsed()))?;
        if output["ok"] != true { return Ok(output); }
        let result = &output["result"];
        let elements = result["elements"].as_array().ok_or("缺少原生控件结构。")?;
        snapshot["treeHash"] = Value::String(tree_hash(elements)?);
        snapshot["elementCount"] = json!(elements.len());
        if child.observed.len() >= 64 {
            child.observed.clear();
        }
        child.observed.insert(handle);
        output["result"] = json!({"snapshot":snapshot, "elements":elements, "pixels":[],
            "structure_status":if elements.is_empty() {"empty"} else {"available"},
            "structure_error":"", "cua":result["cua"]});
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn component_is_anchored_to_installed_application() {
        let root = Path::new(r"C:\workspace\app");
        assert_eq!(installed_root(&root.join(HELPER)), Some(root.to_owned()));
        assert!(installed_root(Path::new(HELPER)).is_none());
        assert!(installed_root(&root.join("scripts/device-helper.ps1")).is_none());
        let lock: Value = serde_json::from_str(LOCK).unwrap();
        assert_eq!(lock["manifest_sha256"].as_str().unwrap().len(), 64);
    }

    #[test]
    fn supplemental_operations_are_not_system_input() {
        assert!(native_background("click", &json!({"request":{"elementId":"1.2","clickCount":2}})));
        assert!(native_background("move", &json!({"request":{"elementId":"1.2"}})));
        assert!(native_background(
            "click",
            &json!({"request":{"x":0,"y":1}})
        ));
        assert!(!native_background(
            "click",
            &json!({"request":{"hardware":true}})
        ));
        assert!(native_background("move", &json!({"request":{"elementId":"3.2","drag":{"toElementId":"3.1"}}})));
        assert!(native_background("type", &json!({"request":{"elementId":"3.2","text":"示例"}})));
        assert!(native_background("scroll", &json!({"request":{"direction":"up"}})));
        assert!(native_background("windowControl", &json!({"request":{"action":"restore"}})));
        assert!(!native_background("type", &json!({"focusFallback":true,"request":{"elementId":"3.2","text":"示例"}})));
        assert!(!native_background(
            "type",
            &json!({"request":{"text":"example"}})
        ));
        assert!(native_background(
            "invokePattern",
            &json!({"request":{"pattern":"toggle"}})
        ));
        assert!(!native_background(
            "invokePattern",
            &json!({"request":{"pattern":"unknown"}})
        ));
    }

    #[test]
    fn structured_tree_preserves_legacy_hash() {
        let item = json!({"elementId":"1.2", "controlType":"Button", "name":"按钮",
            "rect":{"x":-1,"y":2,"width":8,"height":6}});
        let expected = Sha256::digest("1.2|Button|按钮|-1,2,8,6".as_bytes());
        assert_eq!(tree_hash(&[item]).unwrap(), format!("{expected:x}"));
        assert!(tree_hash(&[json!({})]).is_err());
    }
}
