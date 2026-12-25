//! DevicePrivilegeService（设备权限服务）：与桌面程序同寿命。短锁只保护准入和状态，
//! 管道及原生进程在独立的执行器锁内操作。禁止持状态锁等待执行器。
use crate::device_helper::{BatchGuard, BatchSession};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

/// cancelled_program（确定未派发）：保留既有原生代次，不能把旧程序误报为从未创建。
pub(crate) fn cancelled_program(args: &Value, message: &str) -> Value {
    let total = if args["method"] == "batch" {
        args["params"]["steps"].as_array().map_or(0, Vec::len)
    } else {
        1
    };
    let mut result = json!({"code":"PROGRAM_NOT_DISPATCHED","message":message,"executed":false,
        "evidence":{"status":"cancelled","total_steps":total,"completed_steps":[
            {"index":0,"status":"cancelled","dispatched":false,"code":"BATCH_CANCELLED"}]}});
    if let Some(generation) = args["generation"].as_str() {
        result["generation"] = json!(generation);
    }
    result
}

/// is_readiness_query（就绪探测分类）：缺字段的探测也不能进入普通动作队列。
pub(crate) fn is_readiness_query(op: &str, args: &Value) -> bool {
    op == "desktop.execute" && args["method"] == "programReady"
}

/// program_readiness_wait（程序就绪监听）：只有合法票号和时限才可发往旁路。
pub(crate) fn program_readiness_wait<'a>(op: &str, args: &'a Value) -> Option<(&'a str, Duration)> {
    if !is_readiness_query(op, args) {
        return None;
    }
    let owner = args["owner"].as_str()?;
    let generation = args["generation"].as_str()?;
    let ticket = args["params"]["ticket"].as_str()?;
    let milliseconds = args["params"]["waitMs"].as_u64()?;
    if owner.is_empty()
        || owner.len() > 256
        || generation.is_empty()
        || ticket.len() != 32
        || !ticket
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || !(1..=3000).contains(&milliseconds)
    {
        return None;
    }
    Some((ticket, Duration::from_millis(milliseconds)))
}

#[cfg(windows)]
fn readiness_name(ticket: &str) -> Vec<u16> {
    format!("Local\\VoxLock.Readiness.{ticket}")
        .encode_utf16()
        .chain([0])
        .collect()
}

// 只取得事件的同步权限。changed（收到变化通知）仍须由宿主重新查询实际就绪状态。
#[cfg(windows)]
fn wait_readiness_event(
    ticket: &str,
    start: Instant,
    budget: Duration,
    live: impl Fn() -> bool,
) -> &'static str {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{OpenEventW, WaitForSingleObject, SYNCHRONIZATION_SYNCHRONIZE},
    };
    if !live() || start.elapsed() >= budget {
        return "unavailable";
    }
    let event = unsafe {
        OpenEventW(
            SYNCHRONIZATION_SYNCHRONIZE,
            0,
            readiness_name(ticket).as_ptr(),
        )
    };
    if event.is_null() {
        return if live() { "pending" } else { "unavailable" };
    }
    let event = unsafe { OwnedHandle::from_raw_handle(event) };
    loop {
        let remaining = budget.saturating_sub(start.elapsed());
        if !live() || remaining.is_zero() {
            return "unavailable";
        }
        let milliseconds = remaining.as_millis().clamp(1, 25) as u32;
        match unsafe { WaitForSingleObject(event.as_raw_handle(), milliseconds) } {
            WAIT_OBJECT_0 => {
                return if live() && start.elapsed() < budget {
                    "changed"
                } else {
                    "unavailable"
                };
            }
            WAIT_TIMEOUT => {}
            _ => return "unavailable",
        }
    }
}

/// Owner（任务来源）：分别绑定本机服务或远端连接、执行器及服务代次。
#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash)]
pub enum Owner {
    Local(u64, u64, u64),
    Remote(u64, u64, u64),
    Probe,
}
struct Active {
    elevated: bool,    // elevated（本次派发的实际身份），命令只继承启动令牌。
    independent: bool, // independent（独立命令进程已由原管理器接管）。
}
struct Gate {
    remote: Option<Owner>,
    remote_epoch: u64, // 远端会话序号，防止服务重启复用相同连接数字。
    remote_stop: std::sync::Arc<std::sync::atomic::AtomicBool>, // 连接停止标记。
    local_epoch: u64,
    generation: u64,
    closing: bool,
    jobs: HashMap<(String, OwnerKey), Active>,
    batches: BatchSession,
}
#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum OwnerKey {
    Control(Owner),
    Command(u64, u64),
}

pub struct DevicePrivilegeService {
    startup: Option<bool>, // startup（桌面主进程令牌身份）。
    gate: Arc<Mutex<Gate>>,
    changed: Condvar,
    #[cfg(windows)]
    engine: Arc<Mutex<Engine>>,
}

pub(crate) struct Permit<'a> {
    service: &'a DevicePrivilegeService,
    key: (String, OwnerKey),
    pub(crate) elevated: bool,
    generation: u64,
}
impl Permit<'_> {
    pub(crate) fn spawned(&self) {
        let mut g = self.service.gate.lock().unwrap();
        if let Some(job) = g.jobs.get_mut(&self.key) {
            job.independent = true;
        }
        self.service.changed.notify_all();
    }
}
impl Drop for Permit<'_> {
    fn drop(&mut self) {
        self.service.gate.lock().unwrap().jobs.remove(&self.key);
        self.service.changed.notify_all();
    }
}
impl Default for DevicePrivilegeService {
    fn default() -> Self {
        #[cfg(windows)]
        let startup = crate::system_maintenance::elevated().ok();
        #[cfg(not(windows))]
        let startup = Some(false);
        Self::new(startup)
    }
}
impl Gate {
    fn live(&self, owner: Owner) -> bool {
        !self.closing
            && match owner {
                Owner::Remote(..) => {
                    self.remote == Some(owner)
                        && !self.remote_stop.load(std::sync::atomic::Ordering::Acquire)
                }
                Owner::Local(_, _, epoch) => self.local_epoch == epoch,
                Owner::Probe => true,
            }
    }
}
impl DevicePrivilegeService {
    fn new(startup: Option<bool>) -> Self {
        Self {
            startup,
            changed: Condvar::new(),
            gate: Arc::new(Mutex::new(Gate {
                remote: None,
                remote_epoch: 0,
                remote_stop: Default::default(),
                local_epoch: 0,
                generation: 1,
                closing: false,
                jobs: HashMap::new(),
                batches: BatchSession::default(),
            })),
            #[cfg(windows)]
            engine: Default::default(),
        }
    }
    pub fn startup(&self) -> Option<bool> {
        self.startup
    }
    pub fn activate_remote(
        &self,
        connection: u64,
        executor: u64,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Owner {
        let mut g = self.gate.lock().unwrap();
        if let Some(old) = g.remote.take() {
            #[cfg(windows)]
            self.retire_observations(Some(old));
        }
        g.remote_stop = stop;
        g.remote_epoch += 1;
        let owner = Owner::Remote(connection, executor, g.remote_epoch);
        g.remote = Some(owner);
        owner
    }
    pub fn retire_remote(&self, old: Owner) {
        let mut g = self.gate.lock().unwrap();
        if g.remote == Some(old) {
            g.remote = None;
            self.changed.notify_all();
            drop(g);
            #[cfg(windows)]
            self.retire_observations(Some(old));
        }
    }
    pub fn local_epoch(&self, epoch: u64) {
        let mut g = self.gate.lock().unwrap();
        if epoch <= g.local_epoch {
            return;
        }
        g.local_epoch = epoch;
        g.batches = BatchSession::default();
        self.changed.notify_all();
        drop(g);
        #[cfg(windows)]
        self.retire_observations(None);
    }
    // 调用方可能在异步线程上。等待原批次结束后，只回收旧来源的原生引用。
    #[cfg(windows)]
    fn retire_observations(&self, retired: Option<Owner>) {
        let engine = self.engine.clone();
        let gate = self.gate.clone();
        let _ = std::thread::Builder::new()
            .name("device-observation-retire".into())
            .spawn(move || {
                let mut engine = engine.lock().unwrap();
                let Some(owner) = engine.owner else {
                    return;
                };
                let matches = match retired {
                    Some(old) => old == owner,
                    None => matches!(owner, Owner::Local(..)) && !gate.lock().unwrap().live(owner),
                };
                if !matches {
                    return;
                }
                engine.stop_native();
            });
    }
    fn admit(&self, id: &str, key: OwnerKey) -> Result<Permit<'_>, String> {
        let mut g = self.gate.lock().unwrap();
        if g.closing {
            return Err("正在切换权限或退出，任务未派发。".into());
        }
        let elevated = match key {
            OwnerKey::Control(owner) => {
                if !g.live(owner) {
                    return Err("设备连接已失效，操作未派发。".into());
                }
                self.startup.ok_or("无法确认本机启动身份，未派发。")?
            }
            OwnerKey::Command(connection, executor) => {
                if g.remote_epoch != 0
                    && !g.remote.is_some_and(|owner| {
                        matches!(owner,Owner::Remote(c,e,_) if c==connection && e==executor)
                            && g.live(owner)
                    })
                {
                    return Err("命令所属设备连接已退役，未派发。".into());
                }
                self.startup.ok_or("无法确认命令执行身份，未派发。")?
            }
        };
        let key = (id.to_owned(), key);
        if g.jobs.len() >= 64 || g.jobs.contains_key(&key) {
            return Err("作业重复或队列已满，未派发。".into());
        }
        g.jobs.insert(
            key.clone(),
            Active {
                elevated,
                independent: false,
            },
        );
        Ok(Permit {
            service: self,
            key,
            elevated,
            generation: g.generation,
        })
    }
    pub(crate) fn command(
        &self,
        id: &str,
        connection: u64,
        executor: u64,
    ) -> Result<Permit<'_>, String> {
        self.admit(id, OwnerKey::Command(connection, executor))
    }
    pub fn snapshot(&self) -> Value {
        let g = self.gate.lock().unwrap();
        let (state, source) = match self.startup {
            Some(true) => ("elevated", Some("admin_startup")),
            Some(false) => ("standard", None),
            None => ("unavailable", None),
        };
        json!({"state":state,"source":source,"detail":"","stage":"空闲",
            "generation":g.generation,"active":g.jobs.len(),
            "elevated_active":g.jobs.values().filter(|j|j.elevated).count(),
            "fields":{"state":"设备权限状态","source":"权限来源","stage":"切换阶段","detail":"最近一次结果",
                "generation":"控制实例代次","active":"活动作业数","elevated_active":"管理员作业数",
                "independent":"独立后台命令数"},"independent":g.jobs.values().filter(|j|j.independent).count()})
    }
    pub fn identity(&self, mut reply: Value) -> Value {
        if reply["ok"] == true {
            let s = self.snapshot();
            let r = &mut reply["result"];
            r["elevated"] = json!(self.startup);
            r["permission_state"] = s["state"].clone();
            r["permission_source"] = s["source"].clone();
            r["permission_stage"] = s["stage"].clone();
            r["permission_detail"] = s["detail"].clone();
            r["fields"]["elevated"] = json!("桌面主进程管理员身份");
            r["fields"]["permission_state"] = json!("设备权限状态");
            r["fields"]["permission_source"] = json!("设备权限来源");
            r["fields"]["permission_stage"] = json!("切换阶段");
            r["fields"]["permission_detail"] = json!("最近一次切换结果");
        }
        reply
    }
    pub fn closing(&self) {
        let mut g = self.gate.lock().unwrap();
        g.closing = true;
        g.batches = BatchSession::default();
        self.changed.notify_all();
    }
    pub fn manages(op: &str) -> bool {
        matches!(
            op,
            "cua.health"
                | "cua.visual"
                | "cua.watch"
                | "windows"
                | "tree"
                | "readText"
                | "readTable"
                | "desktop.execute"
                | "desktop.cancel"
        )
    }
}

#[cfg(windows)]
#[derive(Clone)]
struct NativeGeneration {
    id: String,
    retired: Arc<std::sync::atomic::AtomicBool>,
    readiness: Option<crate::device_helper::readiness::Client>,
}

#[cfg(windows)]
#[derive(Default)]
struct Engine {
    helper: Option<crate::device_helper::DeviceHelper>,
    owner: Option<Owner>,
    native_generation: Option<NativeGeneration>,
}
#[cfg(windows)]
impl Engine {
    fn prepare(&mut self, path: &Path) -> Result<(), String> {
        if self.helper.is_none() {
            self.helper = Some(crate::device_helper::DeviceHelper::start(path)?);
        }
        Ok(())
    }
    fn stop_native(&mut self) {
        self.invalidate_readiness();
        if let Some(helper) = &mut self.helper {
            helper.stop_native();
        }
        self.owner = None;
    }

    fn invalidate_readiness(&mut self) {
        if let Some(native) = self.native_generation.take() {
            native
                .retired
                .store(true, std::sync::atomic::Ordering::Release);
        }
    }

    fn observe_generation(&mut self, op: &str, reply: &Result<Value, String>) {
        if reply.is_err() {
            self.invalidate_readiness();
        } else if op == "desktop.execute" {
            if let Ok(reply) = reply {
                if reply["ok"] == true {
                    if let Some(generation) = reply["result"]["generation"].as_str() {
                        if !self
                            .native_generation
                            .as_ref()
                            .is_some_and(|current| current.id == generation)
                        {
                            self.invalidate_readiness();
                            self.native_generation = Some(NativeGeneration {
                                id: generation.to_owned(),
                                retired: Default::default(),
                                readiness: self.helper.as_ref().and_then(|h| h.readiness()),
                            });
                        }
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
impl DevicePrivilegeService {
    pub fn call(
        &self,
        path: &Path,
        owner: Owner,
        id: &str,
        op: &str,
        args: &Value,
        timeout: Duration,
        guard: Option<&BatchGuard>,
    ) -> Result<Value, String> {
        let failure = |detail: String, unknown: bool| {
            let mut error = json!({"detail":detail,"message":detail,"executed":false});
            if unknown {
                error.as_object_mut().unwrap().remove("executed");
            }
            if op == "desktop.execute" && !unknown {
                error = cancelled_program(args, &detail);
            }
            json!({"protocol_version":1,"request_id":id,"ok":false,"outcome_unknown":unknown,"error":error})
        };
        let success =
            |result: Value| json!({"protocol_version":1,"request_id":id,"ok":true,"result":result});
        if !Self::manages(op)
            || !self.gate.lock().unwrap().live(owner)
            || (owner == Owner::Probe && op != "cua.health")
        {
            return Ok(failure("设备目标已失效，未派发。".into(), false));
        }
        if op == "desktop.cancel" {
            if !matches!(owner, Owner::Local(..))
                || !args.as_object().is_some_and(|o| o.len() == 1)
                || !args["task_id"]
                    .as_str()
                    .is_some_and(|v| (1..=128).contains(&v.len()))
            {
                return Ok(failure("批次取消参数无效。".into(), false));
            }
            self.gate
                .lock()
                .unwrap()
                .batches
                .cancel(args["task_id"].as_str().unwrap(), 0);
            return Ok(success(json!({"cancelled":true})));
        }
        let start = Instant::now();
        if is_readiness_query(op, args) {
            let expected = args["generation"].as_str().unwrap_or_default();
            let status = |value| success(json!({"generation":expected,"value":value}));
            let Some((ticket, budget)) = program_readiness_wait(op, args) else {
                return Ok(status("unavailable"));
            };
            let budget = timeout.min(budget);
            let (generation, local_guard) = {
                let mut g = self.gate.lock().unwrap();
                if self.startup.is_none() || !g.live(owner) {
                    return Ok(status("unavailable"));
                }
                (
                    g.generation,
                    matches!(owner, Owner::Local(..)).then(|| g.batches.register(id, 0)),
                )
            };
            let guard = guard.or(local_guard.as_ref());
            let live = || {
                let g = self.gate.lock().unwrap();
                g.live(owner)
                    && g.generation == generation
                    && !guard.is_some_and(BatchGuard::stopped)
            };
            if !live() || start.elapsed() >= budget {
                return Ok(status("unavailable"));
            }
            // 就绪查询不占用动作排队位置，不启动或替换其他来源的原生进程。
            let Ok(engine) = self.engine.try_lock() else {
                return Ok(status("pending"));
            };
            if engine.owner != Some(owner) || !live() {
                return Ok(status("unavailable"));
            }
            let Some(native) = engine
                .native_generation
                .as_ref()
                .filter(|current| current.id == expected)
                .cloned()
            else {
                return Ok(status("unavailable"));
            };
            let Some(client) = native.readiness else {
                return Ok(status("unavailable"));
            };
            // 仅克隆旁路发送端。首个字节发送前就释放动作锁，超时不关闭原生进程。
            drop(engine);
            let current = || live() && !native.retired.load(std::sync::atomic::Ordering::Acquire);
            let reply = client
                .query(id, args, start + budget, current)
                .unwrap_or("unavailable");
            return Ok(status(if reply == "listening" {
                wait_readiness_event(ticket, start, budget, current)
            } else {
                reply
            }));
        }
        let permit = match self.admit(id, OwnerKey::Control(owner)) {
            Ok(p) => p,
            Err(e) => return Ok(failure(e, false)),
        };
        let local_guard = if op == "desktop.execute" && matches!(owner, Owner::Local(..)) {
            Some(self.gate.lock().unwrap().batches.register(id, 0))
        } else {
            None
        };
        let guard = guard.or(local_guard.as_ref());
        let mut engine = self.engine.lock().unwrap();
        {
            let g = self.gate.lock().unwrap();
            if !g.live(owner) || g.generation != permit.generation || start.elapsed() >= timeout {
                return Ok(failure("执行器已变化或排队超时，未派发。".into(), false));
            }
        }
        engine.prepare(path)?;
        if owner != Owner::Probe && engine.owner != Some(owner) {
            if engine.owner.is_some() {
                engine.stop_native();
            }
            engine.owner = Some(owner);
        }
        if !self.gate.lock().unwrap().live(owner) {
            return Ok(failure("原设备连接已断开，操作未派发。".into(), false));
        }
        let remaining = timeout.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return Ok(failure("等待控制实例超时，未派发。".into(), false));
        }
        if op == "desktop.execute" {
            // 已在返回途中的旧确认也不能越过下一动作。
            engine.invalidate_readiness();
            crate::device_helper::PREVIEW_OWNER.set(Some((owner, id.to_owned())));
        }
        let reply = engine
            .helper
            .as_mut()
            .unwrap()
            .call_routed(id, op, args, remaining, guard);
        if op == "desktop.execute" {
            crate::device_helper::preview_event(id, serde_json::Value::Null);
            crate::device_helper::PREVIEW_OWNER.set(None);
        }
        engine.observe_generation(op, &reply);
        reply
    }
    pub fn shutdown(&self) {
        self.closing();
        let mut engine = self.engine.lock().unwrap();
        engine.stop_native();
        engine.helper.take();
    }
}

#[cfg(all(windows, test))]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    const LOCAL: Owner = Owner::Local(1, 2, 0);
    const READY_OP: &str = "desktop.execute";

    fn readiness_args(ticket: &str) -> Value {
        json!({"owner":"fixture","generation":"fixture-native","method":"programReady",
            "params":{"ticket":ticket,"waitMs":1000}})
    }

    fn fixture_event(ticket: &str) -> std::os::windows::io::OwnedHandle {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::System::Threading::CreateEventW;
        let raw = unsafe { CreateEventW(std::ptr::null(), 1, 0, readiness_name(ticket).as_ptr()) };
        assert!(!raw.is_null());
        unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(raw) }
    }

    #[test]
    fn readiness_wait_request_requires_strict_ticket_and_milliseconds() {
        let mut args = readiness_args("0123456789abcdef0123456789abcdef");
        assert!(program_readiness_wait(READY_OP, &args).is_some());
        assert!(program_readiness_wait("tree", &args).is_none());
        for invalid in [json!(0), json!(-1), json!(3001), json!(1.5), json!("100")] {
            args["params"]["waitMs"] = invalid;
            assert!(program_readiness_wait(READY_OP, &args).is_none());
        }
        args["params"]["waitMs"] = json!(3000);
        for invalid in [
            "0123456789Abcdef0123456789abcdef",
            "0123456789abcdef0123456789abcde",
            "Local\\other",
        ] {
            args["params"]["ticket"] = json!(invalid);
            assert!(program_readiness_wait(READY_OP, &args).is_none());
        }
        args["params"]["ticket"] = json!("0123456789abcdef0123456789abcdef");
        args["method"] = json!("batch");
        assert!(program_readiness_wait(READY_OP, &args).is_none());
    }

    #[test]
    fn readiness_wait_event_accepts_signal_before_open_and_during_wait() {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::Threading::SetEvent;
        let ticket = uuid::Uuid::new_v4().simple().to_string();
        let event = fixture_event(&ticket);
        assert_ne!(unsafe { SetEvent(event.as_raw_handle()) }, 0);
        assert_eq!(
            wait_readiness_event(&ticket, Instant::now(), Duration::from_secs(1), || true),
            "changed"
        );
        let ticket = uuid::Uuid::new_v4().simple().to_string();
        let event = fixture_event(&ticket);
        let signal = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(25));
            assert_ne!(unsafe { SetEvent(event.as_raw_handle()) }, 0);
            event
        });
        assert_eq!(
            wait_readiness_event(&ticket, Instant::now(), Duration::from_secs(1), || true),
            "changed"
        );
        drop(signal.join().unwrap());
    }

    #[test]
    fn readiness_wait_event_missing_timed_out_and_cancelled_are_safe() {
        let ticket = uuid::Uuid::new_v4().simple().to_string();
        assert_eq!(
            wait_readiness_event(&ticket, Instant::now(), Duration::from_secs(1), || true),
            "pending"
        );
        let _event = fixture_event(&ticket);
        assert_eq!(
            wait_readiness_event(&ticket, Instant::now(), Duration::from_millis(20), || true),
            "unavailable"
        );
        let stop = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(25));
                stop.store(true, Ordering::Release);
            });
            let start = Instant::now();
            assert_eq!(
                wait_readiness_event(&ticket, start, Duration::from_secs(3), || !stop
                    .load(Ordering::Acquire)),
                "unavailable"
            );
            assert!(start.elapsed() < Duration::from_secs(2));
        });
    }

    #[test]
    fn readiness_wait_does_not_queue_or_start_a_native_session() {
        let s = DevicePrivilegeService::new(Some(false));
        let args = readiness_args("0123456789abcdef0123456789abcdef");
        let call = || {
            s.call(
                Path::new("unused"),
                LOCAL,
                "readiness-fixture",
                READY_OP,
                &args,
                Duration::from_secs(1),
                None,
            )
            .unwrap()
        };
        let engine = s.engine.lock().unwrap();
        assert_eq!(call()["result"]["value"], "pending");
        let jobs: Vec<_> = (0..64)
            .map(|i| s.command(&format!("busy-{i}"), 1, 2).unwrap())
            .collect();
        assert_eq!(call()["result"]["value"], "pending");
        assert_eq!(s.snapshot()["active"], 64);
        drop(jobs);
        let mut incomplete = args.clone();
        incomplete["params"]
            .as_object_mut()
            .unwrap()
            .remove("waitMs");
        assert_eq!(
            s.call(
                Path::new("unused"),
                LOCAL,
                "incomplete",
                READY_OP,
                &incomplete,
                Duration::from_secs(1),
                None
            )
            .unwrap()["result"]["value"],
            "unavailable"
        );
        drop(engine);
        assert_eq!(call()["result"]["value"], "unavailable");
        assert!(s.engine.lock().unwrap().helper.is_none());
    }

    #[test]
    fn readiness_stalled_registration_releases_engine_and_preserves_live_program() {
        use std::io::Read;
        use std::sync::mpsc;
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(3)
            .unwrap()
            .join(".local/build/tools/dsh-cua/win-x64/dsh-cua-windows.exe");
        let service = DevicePrivilegeService::new(Some(false));
        let action = |id: &str, args: &Value| {
            service
                .call(
                    &path,
                    LOCAL,
                    id,
                    READY_OP,
                    args,
                    Duration::from_secs(10),
                    None,
                )
                .unwrap()
        };
        let mut request = json!({"owner":"fixture","method":"getCapabilities","params":{}});
        let first = action("first", &request);
        assert_eq!(first["ok"], true, "{first}");
        let generation = first["result"]["generation"].as_str().unwrap();
        request["generation"] = json!(generation);
        let mut probe = readiness_args("0123456789abcdef0123456789abcdef");
        probe["generation"] = json!(generation);
        probe["params"]["waitMs"] = json!(3000);
        probe["params"]["kind"] = json!("edit");
        probe["params"]["title"] = json!("");
        // 只替换登记管道。动作仍由实际构建的原生组件处理，不接触任何窗口或输入。
        let (client, mut input, output) = crate::device_helper::readiness::Client::fixture();
        let original = service
            .engine
            .lock()
            .unwrap()
            .native_generation
            .as_mut()
            .unwrap()
            .readiness
            .replace(client)
            .unwrap();
        let (started, claimed) = mpsc::channel();
        std::thread::scope(|scope| {
            let query = scope.spawn(|| action("probe", &probe));
            std::thread::spawn(move || {
                let mut prefix = [0; 4];
                if input.read_exact(&mut prefix).is_ok() {
                    let _ = started.send(input);
                }
            });
            let _input = claimed.recv_timeout(Duration::from_secs(2)).unwrap();
            assert!(!query.is_finished());
            assert_eq!(service.snapshot()["active"], 0);
            assert!(service.engine.try_lock().is_ok());
            let next = action("next", &request);
            assert_eq!(next["result"]["generation"], generation, "{next}");
            assert_eq!(query.join().unwrap()["result"]["value"], "unavailable");
            drop(output);
        });
        // 必须收到真实原生回执。传输失败与原生确认票不存在是两种情况。
        assert_eq!(
            original.query(
                "absent",
                &probe,
                Instant::now() + Duration::from_secs(2),
                || true
            ),
            Some("unavailable")
        );
        assert_eq!(
            action("after", &request)["result"]["generation"],
            generation
        );
        service.shutdown();
    }

    #[test]
    fn readiness_wait_native_generation_is_invalidated_on_failure_and_owner_change() {
        let mut engine = Engine::default();
        let reply = Ok(json!({"ok":true,"result":{"generation":"fixture-native","value":{}}}));
        engine.observe_generation(READY_OP, &reply);
        let retired = engine.native_generation.as_ref().unwrap().retired.clone();
        assert!(!retired.load(Ordering::Acquire));
        engine.observe_generation(READY_OP, &Err("fixture".into()));
        assert!(retired.load(Ordering::Acquire));
        engine.observe_generation(READY_OP, &reply);
        let retired = engine.native_generation.as_ref().unwrap().retired.clone();
        engine.stop_native();
        assert!(retired.load(Ordering::Acquire));
    }
    #[test]
    fn retired_routes_never_dispatch() {
        for op in [
            "desktop.permission",
            "desktop.focus_once",
            "desktop.assist_start",
            "desktop.assist_stop",
        ] {
            assert!(!DevicePrivilegeService::manages(op));
        }
        assert!(DevicePrivilegeService::manages("desktop.execute"));
    }
    #[test]
    fn connection_identity_survives_repeated_numbers() {
        let s = DevicePrivilegeService::new(Some(false));
        let first = s.activate_remote(1, 2, Default::default());
        let stop = Arc::new(AtomicBool::new(false));
        let second = s.activate_remote(1, 2, stop.clone());
        assert_ne!(first, second);
        assert!(s.admit("old", OwnerKey::Control(first)).is_err());
        assert!(s.admit("new", OwnerKey::Control(second)).is_ok());
        stop.store(true, Ordering::Release);
        assert!(s.command("stopped", 1, 2).is_err());
    }
    #[test]
    fn only_startup_sets_command_and_control_identity() {
        for elevated in [false, true] {
            let s = DevicePrivilegeService::new(Some(elevated));
            assert_eq!(s.command("command", 0, 0).unwrap().elevated, elevated);
            assert_eq!(
                s.admit("control", OwnerKey::Control(LOCAL))
                    .unwrap()
                    .elevated,
                elevated
            );
            assert_eq!(
                s.snapshot()["state"],
                if elevated { "elevated" } else { "standard" }
            );
        }
    }
    #[test]
    fn unknown_identity_is_unavailable() {
        let s = DevicePrivilegeService::new(None);
        assert!(s.command("cmd", 1, 2).is_err());
        assert!(s.admit("ctl", OwnerKey::Control(LOCAL)).is_err());
    }
    #[test]
    fn active_duplicate_cannot_dispatch() {
        let s = DevicePrivilegeService::new(Some(false));
        let job = s.command("cmd", 1, 2).unwrap();
        assert!(s.command("cmd", 1, 2).is_err());
        drop(job);
        assert!(s.command("cmd", 1, 2).is_ok());
    }
    #[test]
    fn retired_epoch_rejects_old_control() {
        let s = DevicePrivilegeService::new(Some(true));
        s.local_epoch(1);
        assert!(s.admit("old", OwnerKey::Control(LOCAL)).is_err());
        assert!(s
            .admit("new", OwnerKey::Control(Owner::Local(1, 2, 1)))
            .is_ok());
    }
    #[test]
    fn shutdown_prevents_late_requests() {
        let s = DevicePrivilegeService::new(Some(true));
        s.shutdown();
        assert!(s.admit("new", OwnerKey::Control(LOCAL)).is_err());
        assert!(s.command("cmd", 1, 2).is_err());
    }
    #[test]
    fn released_jobs_dont_consume_capacity() {
        let s = DevicePrivilegeService::new(Some(false));
        for _ in 0..1100 {
            drop(s.command("cmd", 0, 0).unwrap());
        }
        assert_eq!(s.snapshot()["active"], 0);
    }
}
