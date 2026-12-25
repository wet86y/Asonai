//! 有界声纹录音：复用原生采集泵；停止、断线和超时都归还原麦克风代次。
use crate::Desktop;
use std::sync::{Arc, atomic::{AtomicBool, AtomicU64, Ordering}};
use std::time::Duration;
use asonai_desktop_common::device_worker::{CaptureEvent, WorkerClient};
use asonai_desktop_common::ssh_device::{RemoteDeviceTask, RemoteDeviceTaskResult};

pub struct Intent {
    expires: std::time::Instant, // expires（本机录制意图有效期）。
    consumed: bool, // consumed（一次性意图已被原任务消费）。
    cancel: Arc<AtomicBool>, // cancel（从录音意图贯穿活动采集的取消闩锁）。
}
impl Intent {
    fn consume(&mut self) -> Result<Arc<AtomicBool>, String> {
        if self.consumed || self.cancel.load(Ordering::Acquire) || self.expires <= std::time::Instant::now() { return Err("本机录音意图已消费、取消或过期".into()); }
        self.consumed = true;
        Ok(self.cancel.clone())
    }
}

pub struct IntentGuard { state: Arc<Desktop>, key: String, cancel: Arc<AtomicBool> }
impl Drop for IntentGuard {
    fn drop(&mut self) {
        self.cancel.store(true,Ordering::Release);
        if let Ok(mut intents) = self.state.speaker_intents.lock() {
            if intents.get(&self.key).is_some_and(|intent|Arc::ptr_eq(&intent.cancel,&self.cancel)) {intents.remove(&self.key);}
        }
        if let Ok(slot) = self.state.speaker_capture.lock() {
            if let Some(session) = slot.as_ref().filter(|session| Arc::ptr_eq(&session.cancel,&self.cancel)) {
                session.cancel.store(true, Ordering::Release);
                session.changed.notify_waiters();
            }
        }
    }
}

fn key(core: &str, connection: u64, executor: u64, id: &str) -> String {
    format!("{core}:{connection}:{executor}:{id}")
}
impl Recording {
    fn request_stop(&self, cancel: bool) -> Result<(), String> {
        if !cancel && self.samples.load(Ordering::Acquire) < 80_000 { return Err("录满 5 秒后才可提前停止".into()); }
        if cancel { self.cancel.store(true, Ordering::Release); }
        else { self.stop.store(true, Ordering::Release); }
        self.changed.notify_waiters();
        Ok(())
    }
}

/// register_intent（登记本机录音意图）：只由受信产品窗口的正式采集请求调用。
pub fn register_intent(state: Arc<Desktop>, core: &str, connection: u64, executor: u64, id: &str) -> Result<IntentGuard, String> {
    if id.is_empty() || id.len() > 80 { return Err("采集请求编号无效".into()); }
    let key = key(core, connection, executor, id);
    let cancel=Arc::new(AtomicBool::new(false));
    {
        let mut intents = state.speaker_intents.lock().map_err(|_| "录音意图状态不可用")?;
        intents.retain(|_, intent| intent.expires > std::time::Instant::now());
        if intents.len() >= 8 || intents.contains_key(&key) { return Err("已有录音意图正在处理".into()); }
        intents.insert(key.clone(), Intent { expires:std::time::Instant::now()+Duration::from_secs(60),consumed:false,cancel:cancel.clone() });
    }
    Ok(IntentGuard { state, key, cancel })
}

pub fn cancel_intent(state: &Desktop, core: &str, connection: u64, executor: u64, id: &str) {
    if let Ok(mut intents) = state.speaker_intents.lock() {
        if let Some(intent)=intents.remove(&key(core,connection,executor,id)) {intent.cancel.store(true,Ordering::Release);}
    }
    if let Ok(slot)=state.speaker_capture.lock() {
        if let Some(session)=slot.as_ref().filter(|s|s.core==core && s.connection==connection && s.executor==executor && s.id==id) {
            session.cancel.store(true,Ordering::Release);session.changed.notify_waiters();
        }
    }
}

pub struct Recording {
    id: String, // id（本次有界录音编号）。
    core: String, // core（授权核心运行编号）。
    connection: u64, // connection（原设备连接代次）。
    executor: u64, // executor（原执行器代次）。
    samples: AtomicU64, // samples（真实收到的连续采样数）。
    stop: AtomicBool, // stop（正常提前停止信号）。
    cancel: Arc<AtomicBool>, // cancel（与意图共享的取消且拒绝交付信号）。
    closed: AtomicBool, // closed（麦克风释放已确认）。
    cleaning: AtomicBool, // cleaning（原代次清理只执行一次）。
    changed: tokio::sync::Notify, // changed（独立停止唤醒）。
}

struct Release {
    state: Arc<Desktop>,
    session: Arc<Recording>,
    worker: Option<(WorkerClient, String)>, // worker（原进程客户端与采集代次）。
}

impl Drop for Release {
    fn drop(&mut self) {
        if self.session.cleaning.swap(true, Ordering::AcqRel) { return; }
        let worker = self.worker.take();
        let state = self.state.clone();
        let session = self.session.clone();
        // 清理独立于可能已被取消的任务协程，也绝不查找当前新工作进程。
        std::thread::spawn(move || {
            let released = worker.map(|(worker, owner)| {
                worker.capture_stop_owner(&owner).or_else(|_| {
                    crate::retire_device_worker_if_current(&state, &worker)?;
                    if worker.alive() { Err("原采集进程尚未退出".to_owned()) } else { Ok(()) }
                })
            }).transpose();
            if released.is_err() { session.cancel.store(true, Ordering::Release); }
            if released.is_ok() {
                if let Ok(mut slot) = state.speaker_capture.lock() {
                    if slot.as_ref().is_some_and(|current| Arc::ptr_eq(current, &session)) { *slot = None; }
                }
            }
            session.closed.store(released.is_ok(), Ordering::Release);
            session.changed.notify_waiters();
        });
    }
}

fn matches(session: &Recording, task: &RemoteDeviceTask) -> bool {
    session.core == task.core_session_id && session.connection == task.connection_generation
        && session.executor == task.executor_generation
}

pub fn cancel(state: &Desktop, core: &str, connection: u64, executor: u64) {
    if let Ok(slot) = state.speaker_capture.lock() {
        if let Some(session) = slot.as_ref().filter(|s| s.core == core && s.connection == connection && s.executor == executor) {
            session.cancel.store(true, Ordering::Release);
            session.changed.notify_waiters();
        }
    }
}

async fn wait_closed(session: &Recording) -> Result<(), String> {
    tokio::time::timeout(Duration::from_secs(18), async {
        loop {
            let changed = session.changed.notified();
            if session.closed.load(Ordering::Acquire) { return; }
            // notify_waiters（唤醒现有等待者）可能先于订阅；短周期复核终态。
            tokio::select! { _ = changed => {}, _ = tokio::time::sleep(Duration::from_millis(20)) => {} }
        }
    }).await.map_err(|_| "原采集尚未确认释放麦克风，请重试".to_owned())
}

async fn stop(state: Arc<Desktop>, task: &RemoteDeviceTask) -> Result<RemoteDeviceTaskResult, String> {
    let id = task.arguments["capture_id"].as_str().ok_or("缺少原录音编号")?;
    let session = state.speaker_capture.lock().map_err(|_| "声纹采集状态不可用")?.clone();
    let Some(session) = session.filter(|s| matches(s, task) && s.id == id) else {
        if task.arguments["cancel"] == true {
            cancel_intent(&state, &task.core_session_id, task.connection_generation, task.executor_generation, id);
            return Ok(RemoteDeviceTaskResult { succeeded:true,material:None,result:serde_json::json!({"stopped":true,"cancelled":true}) });
        }
        return Ok(RemoteDeviceTaskResult { succeeded: true, material: None, result: serde_json::json!({"stopped":false}) });
    };
    let cancel = task.arguments["cancel"].as_bool().ok_or("缺少停止方式")?;
    session.request_stop(cancel)?;
    wait_closed(&session).await?;
    Ok(RemoteDeviceTaskResult { succeeded: true, material: None, result: serde_json::json!({"stopped":true,"cancelled":cancel}) })
}

async fn record(state: Arc<Desktop>, task: &RemoteDeviceTask) -> Result<RemoteDeviceTaskResult, String> {
    let id = task.arguments["capture_id"].as_str().filter(|id| !id.is_empty() && id.len() <= 80).ok_or("录音编号无效")?;
    let seconds = task.arguments["seconds"].as_f64().filter(|seconds| (5.0..=10.0).contains(seconds)).ok_or("录音必须为 5 至 10 秒")?;
    let ticket = task.arguments["transfer_id"].as_str().ok_or("缺少原材料票据")?.to_owned();
    let cancellation={
        let mut intents = state.speaker_intents.lock().map_err(|_| "录音意图状态不可用")?;
        let intent = intents.get_mut(&key(&task.core_session_id, task.connection_generation, task.executor_generation, id))
            .ok_or("本机没有匹配的一次性录音意图，拒绝开启麦克风")?;
        intent.consume()?
    };
    let session = Arc::new(Recording { id:id.to_owned(), core:task.core_session_id.clone(),
        connection:task.connection_generation, executor:task.executor_generation,
        samples:AtomicU64::new(0), stop:AtomicBool::new(false), cancel:cancellation,
        closed:AtomicBool::new(false), cleaning:AtomicBool::new(false), changed:tokio::sync::Notify::new() });
    {
        let mut slot = state.speaker_capture.lock().map_err(|_| "声纹采集状态不可用")?;
        if slot.is_some() { return Err("该设备已有声纹录音正在进行".into()); }
        *slot = Some(session.clone());
    }
    let mut release = Release { state:state.clone(), session:session.clone(), worker:None };
    let starting = state.clone();
    let worker = tauri::async_runtime::spawn_blocking(move || crate::ensure_device_worker(&starting))
        .await.map_err(|e| e.to_string())??;
    // 必须先取得唯一事件消费者，不能从直播消费者手里偷帧。
    let events = {
        let slot = state.device_worker.lock().map_err(|_| "设备工作进程不可用")?;
        let owner = slot.as_ref().filter(|owner| owner.client().is_same_worker(&worker)).ok_or("工作进程已更换")?;
        owner.capture_events()
    };
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if session.cancel.load(Ordering::Acquire) { return Err("录音已取消".to_owned()); }
            let active = state.remote_media_channel.lock().map_err(|_| "媒体状态不可用")?.as_ref()
                .filter(|channel| channel.core_session_id == task.core_session_id && channel.connection_generation == task.connection_generation
                    && channel.executor_generation == task.executor_generation)
                .is_some_and(|channel| channel.capture_active.load(Ordering::Acquire));
            if !active { return Ok(()); }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.map_err(|_| "原语音通道尚未确认释放麦克风")??;
    let mut events = tokio::time::timeout(Duration::from_secs(3), events.lock()).await.map_err(|_| "语音采集消费者尚未退出")?;
    while events.try_recv().is_ok() {}
    if session.cancel.load(Ordering::Acquire) { return Err("本次录音已取消".into()); }
    let owner = format!("{}:{}:{}:{}", task.core_session_id, task.connection_generation, task.executor_generation, id);
    release.worker = Some((worker.clone(), owner.clone()));
    let (owned_release, generation) = tauri::async_runtime::spawn_blocking(move || {
        if release.session.cancel.load(Ordering::Acquire) {return Err("本次录音已取消，未开启麦克风".to_owned());}
        let generation = worker.capture_start_exclusive(&owner)?;
        Ok::<_, String>((release, generation))
    }).await.map_err(|e| e.to_string())??;
    let release = owned_release;
    let target_samples = (seconds * 50.0).floor() as u64 * 320;
    let result = async {
        let mut segment = asonai_desktop_common::speaker_recording::SpeakerSegment::new(generation);
        loop {
            if session.cancel.load(Ordering::Acquire) { return Err("本次录音已取消".to_owned()); }
            if session.stop.load(Ordering::Acquire) || segment.samples() >= target_samples { break; }
            let event = tokio::select! {
                event = tokio::time::timeout(Duration::from_secs(3), events.recv()) => event.map_err(|_| "等待麦克风采样超时")?.ok_or("采集进程已关闭")?,
                _ = session.changed.notified() => continue,
            };
            match event {
                CaptureEvent::Frame(frame) if frame.capture_generation == generation => {
                    segment.push(&frame)?;
                    session.samples.store(segment.samples(), Ordering::Release);
                },
                CaptureEvent::Frame(_) => return Err("采集进程代次已变化，请重录".into()),
                CaptureEvent::Stopped { .. } | CaptureEvent::Failed { .. } => return Err("设备采集中断，请重新录制".into()),
            }
        }
        segment.validate()?;
        let count = segment.samples();
        RemoteDeviceTaskResult::with_material(segment.pcm, serde_json::json!({"transfer_id":ticket,
            "sample_count":count,"speech_samples":segment.speech_samples,"voiced_ranges":segment.voiced_ranges,"raw_sum_squares":segment.raw_sum_squares,
            "raw_clipped_samples":segment.raw_clipped_samples,
            "fields":{"sample_count":"真实连续采样数","speech_samples":"原生人声采样数","raw_sum_squares":"前处理前平方和","raw_clipped_samples":"前处理前削波数"}}))
    };
    let outcome = tokio::time::timeout(Duration::from_secs(14), result).await
        .map_err(|_| "录音超过设备硬时限".to_owned()).and_then(|result| result);
    drop(events);
    drop(release);
    wait_closed(&session).await?;
    if session.cancel.load(Ordering::Acquire) { return Err("本次录音已取消或未完成释放".into()); }
    outcome
}

pub async fn execute(state: Arc<Desktop>, task: &RemoteDeviceTask) -> RemoteDeviceTaskResult {
    let result = if task.operation == "audio.record.stop" { stop(state.clone(), task).await } else { record(state.clone(), task).await };
    result.unwrap_or_else(|error| {
        let released = state.speaker_capture.lock().is_ok_and(|slot| slot.as_ref().is_none_or(|session| !matches(session, task)));
        RemoteDeviceTaskResult { succeeded:false, material:None,
            result:serde_json::json!({"error":error,"released":released,"fields":{"error":"声纹采集被拒绝或失败原因","released":"是否已确认释放原麦克风"}}) }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn recording() -> Arc<Recording> {
        Arc::new(Recording {id:"record-a".into(),core:"core-a".into(),connection:7,executor:8,
            samples:AtomicU64::new(0),stop:AtomicBool::new(false),cancel:Arc::new(AtomicBool::new(false)),
            closed:AtomicBool::new(false),cleaning:AtomicBool::new(false),changed:tokio::sync::Notify::new()})
    }
    #[test]
    fn recording_intent_is_single_use_and_expired_intent_never_opens_microphone() {
        let mut intent=Intent {expires:std::time::Instant::now()+Duration::from_secs(1),consumed:false,cancel:Arc::new(AtomicBool::new(false))};
        intent.consume().unwrap();assert!(intent.consume().is_err());
        let mut expired=Intent {expires:std::time::Instant::now(),consumed:false,cancel:Arc::new(AtomicBool::new(false))};
        assert!(expired.consume().is_err());assert!(!expired.consumed);
        assert_ne!(key("core-a",7,8,"same"),key("core-b",7,8,"same"));
        assert_ne!(key("core-a",7,8,"same"),key("core-a",8,8,"same"));
    }
    #[test]
    fn early_stop_uses_received_samples_but_cancel_is_immediate() {
        let recording=recording();
        recording.samples.store(79_999,Ordering::Release);
        assert!(recording.request_stop(false).is_err());assert!(!recording.stop.load(Ordering::Acquire));
        recording.samples.store(80_000,Ordering::Release);
        recording.request_stop(false).unwrap();assert!(recording.stop.load(Ordering::Acquire));
        let pending=super::tests::recording();
        pending.request_stop(true).unwrap();assert!(pending.cancel.load(Ordering::Acquire));
        assert!(!pending.closed.load(Ordering::Acquire));
    }
    #[test]
    fn cancellation_survives_the_handoff_from_intent_to_active_recording() {
        let cancellation=Arc::new(AtomicBool::new(false));
        let mut intent=Intent {expires:std::time::Instant::now()+Duration::from_secs(1),consumed:false,cancel:cancellation.clone()};
        let handoff=intent.consume().unwrap();
        cancellation.store(true,Ordering::Release); // 取消落在消费意图与安装活动槽之间。
        assert!(handoff.load(Ordering::Acquire));
        assert!(intent.consume().is_err());
    }
    #[tokio::test]
    async fn cancellation_signal_is_not_microphone_release_confirmation() {
        let recording=recording();let owned=recording.clone();
        let waiting=tokio::spawn(async move {wait_closed(&owned).await});
        recording.request_stop(true).unwrap();
        tokio::task::yield_now().await;assert!(!waiting.is_finished());
        recording.closed.store(true,Ordering::Release);recording.changed.notify_waiters();
        tokio::time::timeout(Duration::from_secs(1),waiting).await.unwrap().unwrap().unwrap();
    }
}
