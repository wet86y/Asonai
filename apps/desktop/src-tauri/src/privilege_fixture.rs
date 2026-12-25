//! 双机验收夹具，仅用于独立验收构建。仅允许操作专用窗口，不接受通用设备命令。
use super::*;
use serde_json::{json, Value};
use std::path::Path;
use voice_desktop_common::{device_privilege::Owner, ssh_device::SshDeviceTarget};

fn target(root: &Path) -> Result<(u32, u64), String> {
    let pid = fs::read_to_string(root.join("ready"))
        .map_err(|e| e.to_string())?
        .trim()
        .parse::<u32>()
        .map_err(|_| "窗口进程编号无效")?;
    let title = format!("VoxLock form {pid}")
        .encode_utf16()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut actual = 0;
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, GetWindowThreadProcessId};
        let window = FindWindowW(std::ptr::null(), title.as_ptr());
        if window.is_null() || GetWindowThreadProcessId(window, &mut actual) == 0 || pid != actual {
            return Err("专用窗口身份不符".into());
        }
        Ok((pid, window as u64))
    }
}
fn batch(tree: &Value, pid: u32, window: u64) -> Result<Value, String> {
    let mut target = tree["snapshot"].clone();
    if target["processId"] != pid
        || target["windowId"] != window
        || target["title"] != format!("VoxLock form {pid}")
    {
        return Err("观察目标不属于本轮夹具".into());
    }
    target["origin"] = tree["cua"]["origin"].clone();
    target["generation"] = tree["cua"]["generation"].clone();
    let elements = tree["elements"].as_array().ok_or("未取得控件")?;
    let element = |name: &str| {
        elements
            .iter()
            .find(|e| e["name"] == name)
            .and_then(|e| e["elementId"].as_str())
            .ok_or("夹具缺少指定控件")
    };
    Ok(json!({"steps":[
        {"kind":"type","window":target,"input":{"elementId":element("Fixture note")?,"text":"VoxLock QA 731"}},
        {"kind":"invoke","window":target,"input":{"elementId":element("Fixture submit")?,"pattern":"invoke"}}
    ],"feedback":"structure"}))
}
fn local(state: &Arc<Desktop>, root: &Path, snapshots: bool) -> Result<Value, String> {
    let (pid, window) = target(root)?;
    let helper = packaged_device_helper_path(&state.context().ok_or("缺少正式工作区")?)
        .ok_or("缺少辅助组件")?;
    let owner = Owner::Local(1, 1, 0);
    let call = |id: &str, op: &str, args: Value| {
        state.privilege.call(
            &helper,
            owner,
            id,
            op,
            &args,
            Duration::from_secs(125),
            None,
        )
    };
    let before = call("before", "cua.health", json!({}))?;
    if before["ok"] != true {
        return Err(before.to_string());
    }
    let tree = json!({"target":{"windowId":window}});
    let baseline = call("ordinary", "tree", tree.clone())?;
    if snapshots {
        // 只读验收使用普通测试窗口，确保切换前确实可读。
        batch(&baseline["result"], pid, window)?;
    }
    let registration = call(
        "enroll",
        "desktop.permission",
        json!({"action":"request","connection":1}),
    )?;
    let ticket = registration["result"]["ticket"]
        .as_u64()
        .ok_or("未取得申请编号")?;
    let accepted = call(
        "confirm",
        "desktop.permission",
        json!({"action":"accept","connection":1,"ticket":ticket}),
    )?;
    fs::write(root.join("accepted.json"), accepted.to_string()).map_err(|e| e.to_string())?;
    if accepted["ok"] != true {
        let restored = call("restored", "cua.health", json!({}))?;
        return Ok(
            json!({"accepted":accepted,"restored":restored,"identity":state.privilege.snapshot()}),
        );
    }
    let observed = call("observe", "tree", tree.clone())?;
    let steps = batch(&observed["result"], pid, window)
        .map_err(|e| format!("{e} {:?}", observed.get("error")))?;
    if target(root)? != (pid, window) {
        return Err("窗口已变化".into());
    }
    if snapshots {
        let released = call("release", "desktop.permission", json!({"action":"release"}))?;
        if released["result"]["state"] != "standard" || target(root)? != (pid, window) {
            return Err("释放未确认或专用窗口已变化".into());
        }
        let after = call("after", "tree", tree)?;
        batch(&after["result"], pid, window)?;
        return Ok(json!({"snapshots":[baseline["result"], observed["result"], after["result"]],
            "accepted":accepted,"released":released}));
    }
    let delivered = call("deliver", "desktop.batch", steps)?;
    let released = call("release", "desktop.permission", json!({"action":"release"}))?;
    let after = call("after", "cua.health", json!({}))?;
    Ok(
        json!({"pid":std::process::id(),"baseline":baseline["ok"],"before":before["result"]["generation"],
        "accepted":accepted,"elevated":observed["result"]["cua"]["generation"],"batch":delivered,"released":released,"after":after}),
    )
}

async fn paired(state: Arc<Desktop>, root: PathBuf, config: Value) -> Result<Value, String> {
    let (pid, window) = target(&root)?;
    let port =
        u16::try_from(config["port"].as_u64().ok_or("缺少回环端口")?).map_err(|e| e.to_string())?;
    let secret = config["private_key"].as_str().ok_or("缺少一次性验收身份")?;
    let client = state.ssh_device.clone();
    client
        .connect_with_test_credentials(
            "execution-check-device",
            SshDeviceTarget {
                address: "127.0.0.1".into(),
                port,
                username: "execution-check".into(),
                host_key_sha256: config["fingerprint"].as_str().ok_or("缺少主机指纹")?.into(),
                gateway_port: 18765,
            },
            secret,
            secret,
            Duration::from_secs(15),
        )
        .await?;
    if !remote_cua_ready(state.clone()).await {
        return Err("原生健康检查失败".into());
    }
    let journal =
        voice_desktop_common::device_receipts::DeviceTaskReceiptJournal::new(root.clone());
    for round in 0..2 {
        let lease = client
            .open_remote_device_session_with_workspaces(
                vec![
                    "desktop_control".into(),
                    voice_desktop_common::desktop_contract::CUA_CAPABILITY.into(),
                    "desktop_identity_v1".into(),
                ],
                vec![],
                Duration::from_secs(12),
            )
            .await?;
        let stop = Arc::new(AtomicBool::new(false));
        let owner = state.privilege.activate_remote(
            lease.connection_generation,
            lease.executor_generation,
            stop.clone(),
        );
        let candidate = state.clone();
        let stop_channel = stop.clone();
        let dir = root.clone();
        let expected = Arc::new(Mutex::new(None::<Value>));
        fs::write(
            root.join(format!("connected-{round}.json")),
            json!({"pid":std::process::id(),"window":window,"state":state.privilege.snapshot()})
                .to_string(),
        )
        .map_err(|e| e.to_string())?;
        let run = client.run_remote_device_task_channel_for_lease_with_receipts(
            lease,
            stop.clone(),
            &journal,
            move |task| {
                let state = candidate.clone();
                let dir = dir.clone();
                let expected = expected.clone();
                let end = stop_channel.clone();
                async move {
                    if target(&dir)? != (pid, window) {
                        return Err("目标已失效".into());
                    }
                    let tree = task.operation == "tree";
                    let release = task.operation == "desktop.permission"
                        && task.arguments["action"] == "release";
                    match task.operation.as_str() {
                        "desktop.identity" if task.arguments == json!({}) => {}
                        "desktop.permission"
                            if matches!(
                                task.arguments["action"].as_str(),
                                Some("request" | "accept" | "release" | "cancel")
                            ) => {}
                        "tree" if task.arguments == json!({"target":{"windowId":window}}) => {}
                        "desktop.batch"
                            if expected.lock().unwrap().take().as_ref()
                                == Some(&task.arguments) => {}
                        _ => return Err("仅允许专用窗口和固定动作".into()),
                    }
                    let result = execute_remote_device_task(state, owner, task).await?;
                    if tree && result.succeeded {
                        *expected.lock().unwrap() = Some(batch(&result.result, pid, window)?);
                    }
                    if (round == 0 && tree && result.succeeded) || release {
                        end.store(true, Ordering::Release);
                    }
                    Ok(result)
                }
            },
        );
        let outcome = tokio::time::timeout(Duration::from_secs(205), run)
            .await
            .map_err(|_| "超时")?;
        state.privilege.retire_remote(owner);
        outcome?;
        if round == 0 {
            // 只在验收夹具等待上一条连接的异步回收完成。
            tokio::time::timeout(Duration::from_secs(25), async {
                while state.privilege.snapshot()["state"] != "standard" {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .map_err(|_| "断线后未恢复普通控制")?;
        }
        if round == 0 && !remote_cua_ready(state.clone()).await {
            return Err("重连前核验失败".into());
        }
    }
    client.disconnect().await?;
    Ok(state.privilege.snapshot())
}
pub(super) fn run(state: Arc<Desktop>) -> Result<(), String> {
    let root = state
        .context()
        .ok_or("缺少工作区")?
        .install
        .join("tmp/privilege-fixture");
    let config: Value =
        serde_json::from_slice(&fs::read(root.join("fixture.json")).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    // 系统管理员启动不会继承调用进程的临时环境变量。此分支只读身份，禁止执行窗口任务。
    if std::env::args().any(|arg| arg == "--privilege-fixture-startup") {
        if config["mode"] != "startup" || state.development || root.join("result.json").exists() {
            return Err("只允许独立身份核验".into());
        }
        let identity = state.privilege.identity(json!({"ok":true,"result":{}}));
        if identity["result"]["elevated"] != true
            || identity["result"]["permission_source"] != "admin_startup"
        {
            return Err("未核验管理员启动身份".into());
        }
        return fs::write(root.join("result.json"), identity.to_string())
            .map_err(|e| e.to_string());
    }
    if state.privilege.startup() != Some(false)
        || state.development
        || root.join("result.json").exists()
    {
        return Err("只允许独立普通权限验收实例".into());
    }
    let result = if config["mode"] == "local" || config["mode"] == "snapshots" {
        local(&state, &root, config["mode"] == "snapshots")
    } else {
        tauri::async_runtime::block_on(paired(state.clone(), root.clone(), config))
    };
    state.privilege.shutdown();
    fs::write(
        root.join("result.json"),
        json!({"result":result}).to_string(),
    )
    .map_err(|e| e.to_string())
}
