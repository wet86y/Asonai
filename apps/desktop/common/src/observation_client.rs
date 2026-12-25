//! 持续观察：采集、拼图、程序音和长期传输分路运行；客户端只持有有界内存。
use crate::{
    desktop_capture::DesktopCapture,
    native_screen::ObservationFrame,
    observation_audio::{AudioQueue, ObservationAudio},
    screen_observation::{Detection, Frame, NativeWorker, WorkerPacket, WatchRegion},
    window_observation::WindowTarget,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    thread::JoinHandle,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
const CHUNK_BYTES: usize = 64 * 1024;
const IMAGE_BYTES: usize = 32 * 1024 * 1024;
const WINDOW: usize = 2;
/// 参考截图的内容矩形与参考尺寸，单位均为像素。每帧从原参考尺寸独立换算。
#[derive(Clone, Copy, Debug, serde::Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
#[doc(hidden)]
pub struct CaptureRegion {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    reference_width: u32,
    reference_height: u32,
}

impl CaptureRegion {
    /// 只在持续观察入口提取检测选项。单次截图仍只接受原来的六个几何字段。
    fn observation(value: &Value) -> Result<(Self, Detection), String> {
        let mut geometry = value.clone();
        let fields = geometry.as_object_mut().ok_or("观察选区字段无效")?;
        let mode = fields.remove("detection");
        let color = fields.remove("focus_color");
        let tolerance = fields.remove("color_tolerance");
        let local = match mode.as_ref() {
            None => color.is_some(),
            Some(v) if v == "scene" => false,
            Some(v) if v == "local" => true,
            _ => return Err("选区检测方式应为 scene（场景）或 local（局部）".into()),
        };
        let focus = parse_focus(color, tolerance, local)?;
        let region: Self = serde_json::from_value(geometry).map_err(|_| "观察选区字段无效")?;
        region.bounds([0, 0, 1, 1])?;
        Ok((region, if local { Detection::Local { focus } } else { Detection::Scene }))
    }

    pub(crate) fn bounds(self, bounds: [i32; 4]) -> Result<[i32; 4], String> {
        fn axis(
            origin: i32,
            end: i32,
            start: u32,
            length: u32,
            reference: u32,
        ) -> Result<(i32, i32), String> {
            let stop = start.checked_add(length).ok_or("选区坐标溢出")?;
            if length == 0
                || reference == 0
                || stop > reference
                || reference > 65535
                || end <= origin
            {
                return Err("选区必须位于参考截图的有效内容区内".into());
            }
            let size = i64::from(end) - i64::from(origin);
            let map = |p: u32| i64::from(origin) + (i64::from(p) * size) / i64::from(reference);
            let left = map(start) as i32;
            Ok((left, (map(stop) as i32).max(left + 1)))
        }
        let (x, r) = axis(
            bounds[0],
            bounds[2],
            self.x,
            self.width,
            self.reference_width,
        )?;
        let (y, b) = axis(
            bounds[1],
            bounds[3],
            self.y,
            self.height,
            self.reference_height,
        )?;
        Ok([x, y, r, b])
    }
}

pub(crate) fn parse_focus(color: Option<Value>, tolerance: Option<Value>, local: bool) -> Result<Option<([u8; 3], u8)>, String> {
    Ok(match color {
            Some(_) if !local => return Err("专注色仅用于局部检测".into()),
            Some(value) => {
                let hex = value.as_str().and_then(|v| v.strip_prefix('#'))
                    .filter(|v| v.len() == 6 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                    .ok_or("专注色应为 #RRGGBB（六位十六进制红绿蓝）")?;
                let [_, r, g, b] = u32::from_str_radix(hex, 16)
                    .map_err(|_| "专注色数值无效")?.to_be_bytes();
                let delta = match tolerance {
                    Some(v) => v.as_u64().filter(|&n| n <= 127)
                        .ok_or("专注色容差应为 0 至 127 的整数")? as u8,
                    None => 32,
                };
                Some(([r, g, b], delta))
            }
            None if tolerance.is_some() => return Err("颜色容差需要专注色".into()),
            None => None,
    })

}

fn parse_watch_regions(value: &Value) -> Result<Vec<Value>, String> {
    let rows = value.as_array().filter(|v| v.len() <= 4).ok_or("局部跟踪须为最多四项的列表")?;
    let explicit = rows.iter().any(|row| row.get("algorithm").is_some());
    let mut names = HashSet::new();
    rows.iter().map(|row| {
        let mut geometry = row.clone();
        let fields = geometry.as_object_mut().ok_or("局部跟踪项无效")?;
        let name = fields.remove("name").and_then(|v| v.as_str().map(str::trim).map(str::to_owned))
            .filter(|v| (1..=32).contains(&v.chars().count()) && !v.chars().any(char::is_control))
            .ok_or("局部跟踪名称无效")?;
        if !names.insert(name.clone()) { return Err("局部跟踪名称重复".into()); }
        let algorithm = fields.remove("algorithm");
        let color = fields.remove("focus_color");
        let tolerance = fields.remove("color_tolerance");
        match algorithm.as_ref().and_then(Value::as_str) {
            Some("scene" | "adaptive") if explicit => {
                parse_focus(color.clone(), tolerance.clone(), algorithm.as_ref().is_some_and(|a| a == "adaptive"))?;
            }
            None if !explicit && algorithm.is_none() && color.is_none() && tolerance.is_none() => (),
            _ => return Err("区域须统一指定 scene（场景）或 adaptive（自适应）算法".into()),
        }
        if !fields.is_empty() || !explicit {
            let region: CaptureRegion = serde_json::from_value(geometry.clone()).map_err(|_| "局部跟踪坐标无效")?;
            region.bounds([0,0,1,1])?;
        }
        geometry["name"] = json!(name);
        if let Some(a) = algorithm { geometry["algorithm"] = a; }
        if let Some(c) = color { geometry["focus_color"] = c; }
        if let Some(t) = tolerance { geometry["color_tolerance"] = t; }
        Ok(geometry)
    }).collect()
}

struct SnapshotRequest {
    id: String, // id（主动查证请求标识）。
    name: Option<String>, // name（可选局部跟踪名称）。
    reply: mpsc::SyncSender<Result<Value,String>>,
}

pub(crate) trait CaptureSource {
    /// None 表示暂无新帧，保留采集会话且不生成新材料。
    fn capture(&mut self) -> Result<Option<ObservationFrame>, String>;
    fn suspend(&mut self) {}
    fn require_canvas(&mut self, _required: bool) {}
    fn describe(&self) -> Value {
        json!({"capture_engine":"synthetic"})
    }
}

struct AudioOnly;
impl CaptureSource for AudioOnly {
    fn capture(&mut self) -> Result<Option<ObservationFrame>, String> { Ok(None) }
    fn describe(&self) -> Value { json!({"capture_engine":"audio_only"}) }
}

#[cfg(test)]
#[test]
fn audio_only_never_opens_an_image_source() {
    let header = json!({"capture_audio":true,"capture_images":false});
    assert_eq!(ObservationClient::open_operation(&header), "open_audio");
    assert_ne!(ObservationClient::selection(&header), ObservationClient::selection(&json!({"capture_audio":true})));
    assert!(AudioOnly.capture().unwrap().is_none());
    assert!(ObservationClient::start_target(Path::new(""), "none", &json!({"capture_images":false,"capture_audio":false})).is_err());
}

/// 采集缺口保存客户端墙钟及设备单调时刻；接收端可沿用媒体时钟映射。
fn capture_gap(state: &mut Value, reason: Option<&str>) {
    let wall = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|v| v.as_secs_f64())
        .unwrap_or(0.);
    let device = crate::wasapi_capture::monotonic_device_time_us().ok();
    if !state["gap_ranges"].is_array() {
        state["gap_ranges"] = json!([]);
    }
    let ranges = state["gap_ranges"].as_array_mut().unwrap();
    if let Some(previous) = ranges.last_mut().filter(|row| row["to"].is_null()) {
        if previous["reason"].as_str() == reason {
            return;
        }
        previous["to"] = json!(wall);
        previous["device_to_us"] = json!(device);
    }
    if let Some(reason) = reason {
        let gap_id = ranges.len() + 1;
        ranges.push(
            json!({"gap_id":gap_id, "from":wall, "to":null, "device_from_us":device,
            "device_to_us":null, "reason":reason}),
        );
    }
    state["gaps"] = json!(ranges.len());
}

/// 状态只传输最多64条缺口增量；原始范围留在客户端，游标包含未闭合的最后一条。
fn observation_state(state: &Value, gap_after: u64) -> Value {
    let mut result = state
        .as_object()
        .unwrap()
        .iter()
        .filter(|(key, _)| key.as_str() != "gap_ranges")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect::<serde_json::Map<String, Value>>();
    let gaps = state["gap_ranges"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter(|row| row["gap_id"].as_u64().unwrap_or(0) >= gap_after)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    result.insert("gap_more".into(), json!(gaps.len() > 64));
    result.insert(
        "gap_ranges".into(),
        Value::Array(gaps.into_iter().take(64).cloned().collect()),
    );
    Value::Object(result)
}

#[derive(Clone)]
struct Image {
    sequence: u64,
    metadata: Value,
    data: Arc<[u8]>,
}
struct Delivery {
    state: Value,
    images: VecDeque<Image>,
    bytes: usize,
    ack_image: u64,
    ack_audio: u64,
    revision: u64,
}
struct Shared {
    delivery: Mutex<Delivery>,
    enabled: AtomicBool,
    stop: AtomicBool,
    reset: AtomicU64,
    image_capacity: AtomicBool,
    subscriber: AtomicU64,
    capacity: Condvar,
    notify: Arc<tokio::sync::Notify>,
    audio: Option<AudioQueue>,
}
impl Shared {
    fn stop(&self) {
        // 条件与唤醒必须共用等待锁，避免停止恰好落在检查条件与进入等待之间。
        let mut delivery = self.delivery.lock().unwrap_or_else(|e| e.into_inner());
        self.stop.store(true, Ordering::Release);
        delivery.state["state"] = json!("closed");
        delivery.revision += 1;
        self.capacity.notify_all();
        self.notify.notify_waiters();
    }
    fn update(&self, update: impl FnOnce(&mut Value)) {
        if let Ok(mut d) = self.delivery.lock() {
            update(&mut d.state);
            d.revision += 1;
        }
        self.notify.notify_waiters();
    }
    fn status(&self, after: u64) -> Result<Value, String> {
        let d = self.delivery.lock().map_err(|_| "观察队列不可用")?;
        Ok(self.delivery_status(&d, after))
    }
    fn delivery_status(&self, d: &Delivery, after: u64) -> Value {
        let mut value = observation_state(&d.state, after);
        value["audio"] = self
            .audio
            .as_ref()
            .map(AudioQueue::status)
            .unwrap_or(json!({"state":"unsupported"}));
        value["pending_image_bytes"] = json!(d.bytes);
        value
    }
    fn acknowledge(&self, image: u64, audio: u64) -> Result<(), String> {
        let mut d = self.delivery.lock().map_err(|_| "观察队列不可用")?;
        if image > d.state["sequence"].as_u64().unwrap_or(0) {
            return Err("图片确认超过采集水位".into());
        }
        if let Some(queue) = &self.audio {
            queue.acknowledge(audio)?;
        } else if audio != 0 {
            return Err("程序音确认不属于当前观察".into());
        }
        d.ack_image = d.ack_image.max(image);
        d.ack_audio = d.ack_audio.max(audio);
        while d
            .images
            .front()
            .is_some_and(|row| row.sequence <= d.ack_image)
        {
            let row = d.images.pop_front().unwrap();
            d.bytes -= row.data.len();
        }
        self.capacity.notify_all();
        self.notify.notify_waiters();
        Ok(())
    }
}

pub struct ObservationClient {
    shared: Arc<Shared>,
    threads: Vec<JoinHandle<()>>,
    audio: Option<ObservationAudio>,
    cycle_id: String,
    selection: Value,
    snapshots: mpsc::SyncSender<SnapshotRequest>,
}
impl ObservationClient {
    pub fn start(root: &Path, cycle: &str) -> Result<Self, String> {
        Self::start_target(root, cycle, &json!({}))
    }
    fn open_operation(header: &Value) -> &'static str {
        if header.get("capture_images") == Some(&Value::Bool(false)) {
            "open_audio"
        } else if header.get("region").is_some() || header.get("monitor_id").is_some() {
            "open_region"
        } else if header.get("window").is_some() {
            "open_window"
        } else {
            "open"
        }
    }
    fn selection(h: &Value) -> Value {
        json!([
            h.get("window"),
            h.get("region"),
            h.get("monitor_id"),
            h["capture_audio"].as_bool().unwrap_or(false),
            h["capture_images"].as_bool().unwrap_or(true)
        ])
    }
    fn start_target(root: &Path, cycle: &str, h: &Value) -> Result<Self, String> {
        let audio = h
            .get("capture_audio")
            .map(|v| v.as_bool().ok_or("程序音采集标记无效"))
            .transpose()?
            .unwrap_or(false);
        let images = h.get("capture_images")
            .map(|v| v.as_bool().ok_or("屏幕图片采集标记无效"))
            .transpose()?.unwrap_or(true);
        if !images {
            if !audio || h.get("region").is_some() || h.get("monitor_id").is_some() || h.get("watch_regions").is_some() {
                return Err("纯程序音不能指定图片范围或关闭程序音".into());
            }
            let window: Option<WindowTarget> = h.get("window")
                .map(|value| serde_json::from_value(value.clone()))
                .transpose().map_err(|_| "程序音窗口身份字段无效")?;
            if let Some(target) = &window {
                target.validate_audio_target()?;
            }
            // 不打开桌面或窗口捕获源。声音任务仍受同一暂停、断开和退出控制。
            let mut actor = Self::start_with_factory(root, cycle, true, window, Detection::Scene, || Ok(AudioOnly))?;
            actor.selection = Self::selection(h);
            return Ok(actor);
        }
        let watch = h.get("watch_regions").map(parse_watch_regions).transpose()?.unwrap_or_default();
        let (region, detection) = match h.get("region") {
            Some(value) => {
                let (rect, detection) = CaptureRegion::observation(value)?;
                (Some(rect), detection)
            }
            None => (None, Detection::Scene),
        };
        let mut actor = if let Some(target) = h.get("window") {
            if h.get("monitor_id").is_some() {
                return Err("窗口观察不能指定显示器".into());
            }
            let window: WindowTarget =
                serde_json::from_value(target.clone()).map_err(|_| "观察窗口身份字段无效")?;
            Self::start_with_factory_regions(root, cycle, audio, Some(window.clone()), detection, watch, move || {
                crate::window_observation::WindowSource::new(window, region)
            })?
        } else {
            let monitor = h
                .get("monitor_id")
                .map(|v| v.as_str().ok_or("显示器标识无效"))
                .transpose()?
                .map(str::to_owned);
            Self::start_with_factory_regions(root, cycle, audio, None, detection, watch, move || {
                DesktopCapture::bind(monitor.as_deref(), region)
            })?
        };
        actor.selection = Self::selection(h);
        Ok(actor)
    }
    #[cfg(test)]
    fn start_with_capture(
        root: &Path,
        cycle: &str,
        capture: impl FnMut() -> Result<ObservationFrame, String> + Send + 'static,
    ) -> Result<Self, String> {
        struct Synthetic<F>(F);
        impl<F: FnMut() -> Result<ObservationFrame, String>> CaptureSource for Synthetic<F> {
            fn capture(&mut self) -> Result<Option<ObservationFrame>, String> {
                (self.0)().map(Some)
            }
        }
        Self::start_with_factory(root, cycle, false, None, Detection::Scene, move || Ok(Synthetic(capture)))
    }
    fn start_with_factory<S: CaptureSource>(
        root: &Path,
        cycle: &str,
        observe_audio: bool,
        window: Option<WindowTarget>,
        detection: Detection,
        create: impl FnOnce() -> Result<S, String> + Send + 'static,
    ) -> Result<Self, String> {
        Self::start_with_factory_regions(root, cycle, observe_audio, window, detection, Vec::new(), create)
    }

    fn start_with_factory_regions<S: CaptureSource>(
        _root: &Path,
        cycle: &str,
        observe_audio: bool,
        window: Option<WindowTarget>,
        detection: Detection,
        watch: Vec<Value>,
        create: impl FnOnce() -> Result<S, String> + Send + 'static,
    ) -> Result<Self, String> {
        let notify = Arc::new(tokio::sync::Notify::new());
        let audio = if observe_audio {
            Some(ObservationAudio::start(window, notify.clone())?)
        } else {
            None
        };
        let explicit_regions=watch.iter().any(|row|row.get("algorithm").is_some());
        let shared = Arc::new(Shared {
            delivery: Mutex::new(Delivery {
                state: json!({"cycle_id":cycle,"sequence":0,
            "major_through":0,"state":"starting","algorithm":"rust","gaps":0,"stream_protocol":2,"watch_regions":[],"watch_regions_requested":watch,"explicit_regions":explicit_regions,"watch_revision":0}),
                images: VecDeque::new(),
                bytes: 0,
                ack_image: 0,
                ack_audio: 0,
                revision: 1,
            }),
            enabled: AtomicBool::new(true),
            stop: AtomicBool::new(false),
            reset: AtomicU64::new(0),
            image_capacity: AtomicBool::new(false),
            subscriber: AtomicU64::new(0),
            capacity: Condvar::new(),
            notify,
            audio: audio.as_ref().map(|a| a.queue.clone()),
        });
        let (sender, frames) = mpsc::sync_channel::<(ObservationFrame, u64, u64, bool)>(2);
        let (ready, readiness) = mpsc::sync_channel(1);
        let capture_shared = shared.clone();
        let capture = std::thread::Builder::new()
            .name("observation-capture".into())
            .spawn(move || {
                let mut source = match create() {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = ready.send(Err(e));
                        return;
                    }
                };
                capture_shared.update(|s| {
                    s["state"] = json!("running");
                    s["capture"] = source.describe();
                });
                if ready.send(Ok(())).is_err() {
                    return;
                }
                let mut reset = capture_shared.reset.load(Ordering::Acquire);
                let mut epoch = 0u64;
                let mut idle = false; // idle（未产生新窗口帧），与丢帧、设备失效和暂停分开记录。
                while !capture_shared.stop.load(Ordering::Acquire) {
                    let tick = Instant::now();
                    let next = capture_shared.reset.load(Ordering::Acquire);
                    if reset != next {
                        source.suspend();
                        reset = next;
                        epoch += 1;
                    }
                    let mut d = match capture_shared.delivery.lock() {
                        Ok(d) => d,
                        Err(_) => break,
                    };
                    while (!capture_shared.enabled.load(Ordering::Acquire)
                        || capture_shared.image_capacity.load(Ordering::Acquire))
                        && !capture_shared.stop.load(Ordering::Acquire)
                    {
                        if capture_shared.image_capacity.load(Ordering::Acquire) {
                            capture_gap(&mut d.state, Some("client_image_capacity"));
                            d.revision += 1;
                        }
                        drop(d);
                        source.suspend();
                        d = match capture_shared.delivery.lock() {
                            Ok(d) => d,
                            Err(_) => return,
                        };
                        if (!capture_shared.enabled.load(Ordering::Acquire)
                            || capture_shared.image_capacity.load(Ordering::Acquire))
                            && !capture_shared.stop.load(Ordering::Acquire)
                        {
                            d = match capture_shared.capacity.wait(d) {
                                Ok(d) => d,
                                Err(_) => return,
                            };
                        }
                        epoch += 1;
                    }
                    let required=d.state["explicit_regions"] != true;
                    drop(d);
                    source.require_canvas(required);
                    if capture_shared.stop.load(Ordering::Acquire) {
                        break;
                    }
                    match source.capture() {
                        Ok(Some(frame)) => match sender.try_send((frame, epoch, reset, std::mem::take(&mut idle))) {
                            Ok(()) => capture_shared.update(|s| {
                                // 显式空值沿原状态合并清除客户端及服务端的旧捕获错误。
                                s["error"] = Value::Null;
                                capture_gap(s, None);
                            }),
                            Err(mpsc::TrySendError::Full(_)) => {
                                epoch += 1;
                                capture_shared.update(|s| {
                                    s["error"] = Value::Null;
                                    capture_gap(s, Some("image_processing_capacity"));
                                });
                            }
                            Err(mpsc::TrySendError::Disconnected(_)) => break,
                        },
                        // 不给旧像素添加新时间；下一有效帧另起采集段，覆盖不跨无帧区间。
                        Ok(None) => idle = true,
                        Err(error) => {
                            epoch += 1;
                            source.suspend();
                            capture_shared.update(|s| {
                                s["error"] = json!(error);
                                capture_gap(s, Some("capture_unavailable"));
                            });
                        }
                    }
                    std::thread::park_timeout(
                        Duration::from_secs_f64(1. / 12.).saturating_sub(tick.elapsed()),
                    );
                }
            })
            .map_err(|e| e.to_string())?;
        let (snapshots, snapshot_requests) = mpsc::sync_channel(4);
        let mosaic_shared = shared.clone();
        let cycle_owned = cycle.to_owned();
        let mosaic = match std::thread::Builder::new()
            .name("observation-mosaic".into())
            .spawn(move || {
                if let Err(error) = produce_images(&mosaic_shared, &cycle_owned, frames, detection, snapshot_requests) {
                    mosaic_shared.update(|s| {
                        s["image_error"] = json!(error);
                        s["state"] = json!("unavailable");
                    });
                    mosaic_shared.enabled.store(false, Ordering::Release);
                }
            }) {
            Ok(t) => t,
            Err(e) => {
                shared.stop();
                let _ = capture.join();
                return Err(e.to_string());
            }
        };
        let mut actor = Self {
            shared,
            threads: vec![capture, mosaic],
            audio,
            cycle_id: cycle.into(),
            selection: Value::Null,
            snapshots,
        };
        match readiness.recv_timeout(Duration::from_secs(20)) {
            Ok(Ok(())) => Ok(actor),
            Ok(Err(e)) => {
                actor.stop();
                Err(e)
            }
            Err(_) => {
                actor.stop();
                Err("观察采集启动超时".into())
            }
        }
    }
    pub fn request(&self, h: Value) -> Result<Value, String> {
        if h.get("cycle_id").is_some_and(|v| *v != self.cycle_id) {
            return Err("观察周期标识不匹配".into());
        }
        match h["operation"].as_str().unwrap_or("") {
            "status" | "poll" => (),
            "clock" => {
                return Ok(
                    json!({"device_time_us":crate::wasapi_capture::monotonic_device_time_us()?}),
                )
            }
            "ack" => {
                self.shared.acknowledge(
                    h["image"].as_u64().ok_or("图片确认无效")?,
                    h["audio"].as_u64().ok_or("音频确认无效")?,
                )?;
            }
            "pause" | "resume" => {
                let enabled = h["operation"] == "resume";
                self.shared.enabled.store(enabled, Ordering::Release);
                self.shared.reset.fetch_add(1, Ordering::AcqRel);
                if let Some(a) = &self.shared.audio {
                    a.set_enabled(enabled);
                }
                self.shared.update(|s| {
                    s["state"] = json!(if enabled { "running" } else { "paused" });
                    capture_gap(s, if enabled { None } else { Some("manual") });
                });
                self.shared.capacity.notify_all();
                for t in &self.threads {
                    t.thread().unpark();
                }
            }
            "watch_regions" => {
                let rows = parse_watch_regions(&h["watch_regions"])?;
                if self.selection[4] == false && !rows.is_empty() { return Err("纯程序音没有局部跟踪画面".into()); }
                let mut delivery = self.shared.delivery.lock().map_err(|_| "观察队列不可用")?;
                if let (Some(width),Some(height)) = (delivery.state["source_width"].as_u64(),delivery.state["source_height"].as_u64()) {
                    let regions=rows.iter().map(|row|WatchRegion::map(row,width as usize,height as usize)).collect::<Result<Vec<_>,_>>()?;
                    delivery.state["watch_regions"]=json!(rows);
                    delivery.state["watch_region_details"]=json!(regions.iter().filter(|r|r.explicit()).map(|r|r.configured_info([width as usize,height as usize])).collect::<Vec<_>>());
                    delivery.state["watch_regions_error"]=Value::Null;
                } else if rows.is_empty() {
                    delivery.state["watch_regions"]=json!([]);
                    delivery.state["watch_region_details"]=json!([]);
                    delivery.state["watch_regions_error"]=Value::Null;
                } else {
                    delivery.state["watch_region_details"]=json!([]);
                    delivery.state["watch_regions_error"]=json!("等待真实采样确认局部范围");
                }
                let before = delivery.state["watch_regions_requested"].as_array().cloned().unwrap_or_default();
                if let Some(status) = delivery.state["watch_region_status"].as_object_mut() {
                    status.retain(|name,_| rows.iter().any(|row| row["name"] == *name && before.contains(row)));
                }
                let explicit=if rows.is_empty() { delivery.state["explicit_regions"]==true } else { rows.iter().any(|row|row.get("algorithm").is_some()) };
                delivery.state["explicit_regions"]=json!(explicit);
                delivery.state["watch_revision"]=json!(delivery.state["watch_revision"].as_u64().unwrap_or(0)+1);
                delivery.state["watch_regions_requested"] = json!(rows);
                delivery.revision += 1;
                drop(delivery);
                self.shared.notify.notify_waiters();
            }
            "snapshot" => {
                if !self.shared.enabled.load(Ordering::Acquire) || self.selection[4] == false {
                    return Err("当前观察暂停或没有图片采集".into());
                }
                if self.shared.image_capacity.load(Ordering::Acquire) {
                    return Err("当前图片通道积压，请在交付后重查".into());
                }
                let id = h["snapshot_id"].as_str().filter(|v| !v.is_empty() && v.len() <= 128).ok_or("主动查证标识无效")?.to_owned();
                let name = h.get("name").map(|v| v.as_str().map(str::to_owned).ok_or("局部跟踪名称无效")).transpose()?;
                let (reply, outcome) = mpsc::sync_channel(1);
                self.snapshots.try_send(SnapshotRequest { id, name, reply }).map_err(|_| "主动查证通道暂不可用")?;
                return outcome.recv_timeout(Duration::from_secs(3)).map_err(|_| "主动查证暂无可交付画面")?;
            }
            "stop" => {
                self.shared.stop();
            }
            _ => return Err("不支持的观察控制操作".into()),
        }
        self.shared.status(h["gap_after"].as_u64().unwrap_or(0))
    }
    pub fn subscribe(&self) -> ObservationSubscription {
        let subscriber = self.shared.subscriber.fetch_add(1, Ordering::AcqRel) + 1;
        self.shared.notify.notify_waiters();
        ObservationSubscription {
            shared: self.shared.clone(),
            cycle: self.cycle_id.clone(),
            subscriber,
            cursors: [Cursor::default(), Cursor::default()],
            lane: 0,
            revision: 0,
            audio_state: Value::Null,
            gap_after: 0,
        }
    }
    pub fn stop(&mut self) {
        self.shared.stop();
        for t in &self.threads {
            t.thread().unpark();
        }
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
        self.audio.take();
    }
}
impl Drop for ObservationClient {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 配置写入可能与静止窗口的候选确认并发。先采样最新委派范围，再确认已有候选。
fn flush_for_scope(shared:&Shared,algorithm:&mut NativeWorker) -> Result<Vec<WorkerPacket>,String> {
    if shared.delivery.lock().map_err(|_| "观察队列不可用")?.state["explicit_regions"]==true {
        algorithm.suppress_implicit();
    }
    algorithm.flush_pending()
}

fn produce_images(
    shared: &Shared,
    cycle: &str,
    frames: mpsc::Receiver<(ObservationFrame, u64, u64, bool)>,
    detection: Detection,
    snapshot_requests: mpsc::Receiver<SnapshotRequest>,
) -> Result<(), String> {
    let mut algorithm = NativeWorker::with_detection(cycle, detection)?;
    let mut origin = 0;
    let mut epoch = None;
    let mut monitor = String::new();
    let mut pending_since = None;
    let mut last_frame_at = None;
    let mut serial = 0;
    let mut latest: Option<ObservationFrame> = None;
    let mut latest_reset = 0;
    let mut watch_configuration=None;
    while !shared.stop.load(Ordering::Acquire) {
        let mut snapshot_full=false;
        while let Ok(request) = snapshot_requests.try_recv() {
            let result = (|| -> Result<Value,String> {
                if !shared.enabled.load(Ordering::Acquire) || latest_reset != shared.reset.load(Ordering::Acquire) { return Err("当前采集段已暂停或变更".into()); }
                let source = latest.as_ref().ok_or("当前采集源尚无真实画面")?;
                let state = shared.status(0)?;
                if state["error"].is_string() { return Err("当前采集源暂不可用".into()); }
                let raw = source.original.as_ref().ok_or("当前采集源未提供原分辨率画面")?;
                let selected_name=request.name.as_deref().or_else(|| {
                    if state["explicit_regions"]==true {
                        let rows=state["watch_regions"].as_array()?;
                        if rows.len()==1 { return rows[0]["name"].as_str(); }
                    }
                    None
                });
                if selected_name.is_none() && state["explicit_regions"]==true { return Err("独立区域主动查证须指定一个区域名称".into()); }
                let (rgb,width,height,info,bounds) = if let Some(name) = selected_name {
                    let row = state["watch_regions"].as_array().and_then(|rows| rows.iter().find(|row| row["name"] == name)).ok_or("当前观察没有此局部跟踪区域")?;
                    let region = WatchRegion::map(row,raw.width,raw.height)?;
                    let [x,y,right,bottom] = region.bounds;
                    let info=region.info([raw.width,raw.height],state["watch_revision"].as_u64().unwrap_or(0),"snapshot");
                    let (width,height)=region.size();
                    let [left,top,_,_] = source.monitor_bounds;
                    (region.crop(raw),width,height,info,json!([left+x as i32,top+y as i32,left+right as i32,top+bottom as i32]))
                } else {
                    (raw.rgb.to_vec(),raw.width,raw.height,Value::Null,json!(source.monitor_bounds))
                };
                let packets = algorithm.snapshot(Frame { rgb,t: (source.device_time_us-origin) as f64/1e6,
                    captured_at: source.captured_at, device_time_us: source.device_time_us, monitor_bounds: bounds },
                    width,height,info,request.id.clone())?;
                snapshot_full|=packets.iter().any(|packet|packet.header["status"]["pause_reason"]=="capacity");
                publish_ready(shared, packets, &mut pending_since);
                Ok(json!({"snapshot_id":request.id,"device_time_us":source.device_time_us}))
            })();
            let _ = request.reply.send(result);
            if snapshot_full { break; }
        }
        if snapshot_full { seal_images(shared,&mut algorithm,&mut serial)?;pending_since=None; }
        let wait = [pending_since, last_frame_at].into_iter().flatten()
            .map(|at: Instant| Duration::from_millis(400).saturating_sub(at.elapsed()))
            .min()
            .unwrap_or(Duration::from_millis(400));
        match frames.recv_timeout(wait) {
            Ok((mut frame, frame_epoch, frame_reset, after_idle)) => {
                if frame_reset != shared.reset.load(Ordering::Acquire) { continue; }
                let reset = epoch != Some(frame_epoch) || monitor != frame.monitor_key;
                if reset || after_idle {
                    // 先封旧段，覆盖范围不能跨越暂停、丢帧或目标切换。
                    publish_ready(shared, flush_for_scope(shared,&mut algorithm)?, &mut pending_since);
                    seal_images(shared, &mut algorithm, &mut serial)?;
                    pending_since = None;
                    algorithm.begin_capture_segment(!reset)?;
                    if reset { watch_configuration=None; }
                    origin = frame.device_time_us;
                    epoch = Some(frame_epoch);
                    monitor = frame.monitor_key.clone();
                }
                latest_reset = frame_reset;
                latest=Some(ObservationFrame { rgb:Vec::new(),original:frame.original.clone(),captured_at:frame.captured_at,
                    device_time_us:frame.device_time_us,monitor_key:frame.monitor_key.clone(),monitor_bounds:frame.monitor_bounds });
                if let Some(raw)=frame.original.as_ref() {
                    let (config,rows)={
                        let delivery=shared.delivery.lock().map_err(|_| "观察队列不可用")?;
                        let config=(delivery.state["watch_revision"].as_u64().unwrap_or(0),raw.width,raw.height,delivery.state["explicit_regions"]==true);
                        let rows=if watch_configuration!=Some(config) { delivery.state["watch_regions_requested"].as_array().cloned().unwrap_or_default() } else { Vec::new() };
                        (config,rows)
                    };
                    if watch_configuration!=Some(config) {
                        let mut regions=Vec::new();
                        let mut errors=Vec::new();
                        for row in &rows {
                            match WatchRegion::map(row,raw.width,raw.height) {
                                Ok(region)=>regions.push(region),
                                Err(error)=>errors.push(format!("{}：{}",row["name"],error)),
                            }
                        }
                        let packets=algorithm.watch_regions(&regions,raw.width,raw.height,config.3)?;
                        let full=packets.iter().any(|packet|packet.header["status"]["pause_reason"]=="capacity");
                        publish_ready(shared,packets,&mut pending_since);
                        if full { seal_images(shared,&mut algorithm,&mut serial)?;pending_since=None; }
                        let mut delivery=shared.delivery.lock().map_err(|_| "观察队列不可用")?;
                        if delivery.state["watch_revision"].as_u64().unwrap_or(0)==config.0 {
                            delivery.state["source_width"]=json!(raw.width);
                            delivery.state["source_height"]=json!(raw.height);
                            delivery.state["watch_regions"]=json!(regions.iter().map(|region|&region.request).collect::<Vec<_>>());
                            delivery.state["watch_region_details"]=json!(regions.iter().filter(|region|region.explicit()).map(|region|region.configured_info([raw.width,raw.height])).collect::<Vec<_>>());
                            delivery.state["watch_regions_error"]=if errors.is_empty() { Value::Null } else { json!(errors.join("；")) };
                        }
                        watch_configuration=Some(config);
                    }
                    if !config.3 && frame.rgb.is_empty() { frame.rgb=raw.canvas(); }
                    let mut delivery=shared.delivery.lock().map_err(|_| "观察队列不可用")?;
                    delivery.state["last_sample_device_time_us"]=json!(frame.device_time_us);
                    delivery.revision+=1;
                } else if shared.status(0)?["explicit_regions"]==true {
                    return Err("当前采集源无法提供独立区域所需原始画面".into());
                }
                let packets = algorithm.push_source(Frame {
                    rgb: frame.rgb,
                    t: (frame.device_time_us - origin) as f64 / 1_000_000.,
                    captured_at: frame.captured_at,
                    device_time_us: frame.device_time_us,
                    monitor_bounds: json!(frame.monitor_bounds),
                },frame.original.as_ref())?;
                last_frame_at = Some(Instant::now());
                let full=packets.iter().any(|packet|packet.header["status"]["pause_reason"]=="capacity");
                publish_ready(shared, packets, &mut pending_since);
                if full { seal_images(shared,&mut algorithm,&mut serial)?;pending_since=None; }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if last_frame_at.is_some_and(|at| at.elapsed() >= Duration::from_millis(400)) {
                    // 静态窗口可能只提交一帧。沿既有封图窗口确认已持有的候选，
                    // 不等待下一次画面变化，也不复制旧像素充当后继采样。
                    publish_ready(shared, flush_for_scope(shared,&mut algorithm)?, &mut pending_since);
                    seal_images(shared, &mut algorithm, &mut serial)?;
                    pending_since = None;
                    last_frame_at = None;
                }
            }
        }
        if pending_since.is_some_and(|at| at.elapsed() >= Duration::from_millis(400)) {
            seal_images(shared, &mut algorithm, &mut serial)?;
            pending_since = None;
        }
    }
    Ok(())
}
fn publish_ready(shared: &Shared, packets: Vec<WorkerPacket>, pending_since: &mut Option<Instant>) {
    if packets.is_empty() { return; }
    shared.update(|s| {
        for packet in packets {
            if packet.header["event"] == "ready" {
                pending_since.get_or_insert_with(Instant::now);
                s["sequence"] = packet.header["sequence"].clone();
                if packet.header["major"] == true {
                    s["major_through"] = packet.header["sequence"].clone();
                }
                if packet.header["via"] != "snapshot" {
                    if let Some(name) = packet.header["watch_name"].as_str() {
                        let info=&packet.header["watch_region"];
                        let current=s["watch_regions_requested"].as_array().is_some_and(|rows| rows.iter().any(|row| {
                            row["name"]==name && row.as_object().is_some_and(|spec|spec.iter().all(|(key,value)|info[key]==*value))
                        }));
                        if current {
                            let previous=s["watch_region_status"][name]["changes"].as_u64().unwrap_or(0);
                            s["watch_region_status"][name]=json!({"changes":previous+1,"last_retained_device_time_us":packet.header["device_time_us"],"algorithm":info["algorithm"],"method":info["method"]});
                        }
                    } else {
                        s["last_retained_device_time_us"] = packet.header["device_time_us"].clone();
                    }
                }
            }
        }
    });
}
fn seal_images(
    shared: &Shared,
    algorithm: &mut NativeWorker,
    serial: &mut u64,
) -> Result<(), String> {
    *serial += 1;
    let id = format!("push-{serial}");
    let packets = algorithm.request(json!({"operation":"freeze","request_id":id}), &[])?;
    for packet in packets.into_iter().filter(|p| p.header["event"] == "asset") {
        let metadata = packet.header["asset"].clone();
        let sequence = metadata["frames"]
            .as_array()
            .and_then(|f| f.last())
            .and_then(|f| f["sequence"].as_u64())
            .ok_or("拼图缺少代表帧")?;
        let mut d = shared.delivery.lock().map_err(|_| "观察队列不可用")?;
        while d.bytes + packet.data.len() > IMAGE_BYTES && !shared.stop.load(Ordering::Acquire) {
            shared.image_capacity.store(true, Ordering::Release);
            d = shared.capacity.wait(d).map_err(|_| "观察容量等待失败")?;
        }
        shared.image_capacity.store(false, Ordering::Release);
        shared.capacity.notify_all();
        if shared.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        d.bytes += packet.data.len();
        d.images.push_back(Image {
            sequence,
            metadata,
            data: packet.data,
        });
        drop(d);
        shared.notify.notify_waiters();
    }
    let status = algorithm.request(json!({"operation":"acknowledge","request_id":id}), &[])?;
    if status
        .iter()
        .any(|packet| packet.header["status"]["pause_reason"] == "capacity")
    {
        algorithm.request(json!({"operation":"resume"}), &[])?;
    }
    Ok(())
}

#[derive(Default)]
struct Cursor {
    sequence: u64,
    offset: usize,
    sent: VecDeque<u64>,
}
pub struct ObservationPacket {
    pub header: Value,
    pub data: Vec<u8>,
}
impl ObservationPacket {
    pub fn encode(&self) -> Result<Vec<u8>, String> {
        let header = serde_json::to_vec(&self.header).map_err(|e| e.to_string())?;
        if header.len() > 16384 || self.data.len() > CHUNK_BYTES {
            return Err("观察分块超限".into());
        }
        let mut raw = Vec::with_capacity(4 + header.len() + self.data.len());
        raw.extend_from_slice(&(header.len() as u32).to_le_bytes());
        raw.extend(header);
        raw.extend(&self.data);
        Ok(raw)
    }
}
pub struct ObservationSubscription {
    shared: Arc<Shared>,
    cycle: String,
    subscriber: u64,
    cursors: [Cursor; 2],
    lane: usize,
    revision: u64,
    audio_state: Value, // audio_state（上一次已推送的程序音状态），独立于画面修订号。
    gap_after: u64,
}
impl ObservationSubscription {
    pub fn is_closed(&self) -> bool {
        self.shared.stop.load(Ordering::Acquire)
            || self.shared.subscriber.load(Ordering::Acquire) != self.subscriber
    }
    pub async fn next_packet(&mut self) -> Result<Option<ObservationPacket>, String> {
        loop {
            let notify = self.shared.notify.clone();
            let ready = notify.notified();
            tokio::pin!(ready);
            ready.as_mut().enable();
            if self.is_closed() {
                return Ok(None);
            }
            if let Some(packet) = self.try_next()? {
                return Ok(Some(packet));
            }
            ready.await;
        }
    }
    fn try_next(&mut self) -> Result<Option<ObservationPacket>, String> {
        let d = self.shared.delivery.lock().map_err(|_| "观察队列不可用")?;
        // 每次最多发送一块，交替检查两路；图片的整图大小不决定音频等待时间。
        for _ in 0..2 {
            let lane = self.lane;
            self.lane = 1 - self.lane;
            let ack = if lane == 0 { d.ack_image } else { d.ack_audio };
            let c = &mut self.cursors[lane];
            while c.sent.front().is_some_and(|s| *s <= ack) {
                c.sent.pop_front();
            }
            if c.offset == 0 && c.sent.len() >= WINDOW {
                continue;
            }
            if lane == 0 {
                if let Some(image) = d.images.iter().find(|i| {
                    if c.offset > 0 {
                        i.sequence == c.sequence
                    } else {
                        i.sequence > c.sequence.max(ack)
                    }
                }) {
                    let packet = chunk("image", image.sequence, &image.metadata, &image.data, c);
                    return Ok(Some(packet));
                }
            } else if let Some(audio) = self.shared.audio.as_ref().and_then(|a| {
                a.next(if c.offset > 0 {
                    c.sequence - 1
                } else {
                    c.sequence.max(ack)
                })
            }) {
                return Ok(Some(chunk(
                    "audio",
                    audio.sequence,
                    &audio.metadata(&self.cycle),
                    &audio.pcm,
                    c,
                )));
            }
        }
        if self.revision != d.revision
            || self.shared.audio.as_ref().is_some_and(|audio| audio.status() != self.audio_state)
        {
            self.revision = d.revision;
            // 同一次加锁采样画面和修订号，避免将新画面按旧修订号提前推送。
            let state = self.shared.delivery_status(&d, self.gap_after);
            drop(d);
            self.audio_state = state["audio"].clone();
            if let Some(rows) = state["gap_ranges"].as_array() {
                for row in rows {
                    if let Some(id) = row["gap_id"].as_u64() {
                        self.gap_after = if row["to"].is_null() { id } else { id + 1 };
                    }
                }
            }
            if state["gap_more"] == true {
                self.revision = 0;
            }
            return Ok(Some(ObservationPacket {
                header: json!({"kind":"state","state":state,"payload_bytes":0}),
                data: vec![],
            }));
        }
        Ok(None)
    }
}
fn chunk(
    kind: &str,
    sequence: u64,
    metadata: &Value,
    data: &[u8],
    cursor: &mut Cursor,
) -> ObservationPacket {
    let offset = cursor.offset;
    let end = (offset + CHUNK_BYTES).min(data.len());
    let mut header = json!({"kind":kind,"sequence":sequence,"offset":offset,"total":data.len(),"payload_bytes":end-offset});
    if offset == 0 {
        header["metadata"] = metadata.clone();
    }
    cursor.sequence = sequence;
    cursor.offset = if end == data.len() {
        cursor.sent.push_back(sequence);
        0
    } else {
        end
    };
    ObservationPacket {
        header,
        data: data[offset..end].to_vec(),
    }
}
/// ObservationManager（远端观察管理器）：一个认证连接代次仅持有一个运行周期。
#[derive(Default)]
pub struct ObservationManager {
    state: std::sync::Mutex<ObservationManagerState>,
}

#[derive(Default)]
struct ObservationManagerState {
    generation: Option<(u64, u64)>, // generation（已认证任务通道的当前代次）。
    active: HashMap<String, ObservationClient>,
    retired: HashSet<((u64, u64), String)>, // retired（结束后不能被迟到启动请求复活的周期）。
}

impl ObservationManager {
    pub fn activate_generation(&self, generations: (u64, u64)) {
        if let Ok(mut state) = self.state.lock() {
            if state.generation != Some(generations) {
                state.active.clear();
                state.retired.clear();
                state.generation = Some(generations);
            }
        }
    }

    pub fn execute(
        &self,
        root: &Path,
        generations: (u64, u64),
        header: Value,
    ) -> Result<Value, String> {
        let cycle = header["cycle_id"]
            .as_str()
            .filter(|v| !v.is_empty() && v.len() <= 128)
            .ok_or("缺少有效观察周期")?
            .to_owned();
        let operation = header["operation"].as_str().ok_or("缺少观察操作")?;
        let mut state = self.state.lock().map_err(|e| e.to_string())?;
        if state.generation != Some(generations) {
            return Err("观察控制不属于当前认证连接".into());
        }
        if state.retired.contains(&(generations, cycle.clone())) {
            return Err("观察周期已经结束，不能重新启动".into());
        }
        if matches!(operation, "open" | "open_window" | "open_region" | "open_audio") {
            if operation != ObservationClient::open_operation(&header) {
                return Err("观察启动操作与窗口目标不匹配".into());
            }
            if let Some(client) = state.active.get(&cycle) {
                if client.selection != ObservationClient::selection(&header) {
                    return Err("已开启的观察周期不能更换采集目标".into());
                }
                return client.request(json!({"operation":"status"}));
            }
            if state.active.len() >= 8 {
                return Err("该设备同时观察目标达到上限。".into());
            }
            let client = ObservationClient::start_target(root, &cycle, &header)?;
            let status = client.request(json!({"operation":"status"}))?;
            state.active.insert(cycle, client);
            return Ok(status);
        }
        let client = state.active.get(&cycle).ok_or("观察周期未运行或已结束")?;
        let result = client.request(header.clone());
        if operation == "stop" {
            state.active.remove(&cycle);
            state.retired.insert((generations, cycle));
        }
        result
    }

    pub fn subscribe(
        &self,
        generations: (u64, u64),
        cycle: &str,
    ) -> Result<ObservationSubscription, String> {
        let state = self.state.lock().map_err(|_| "观察管理器不可用")?;
        if state.generation != Some(generations) {
            return Err("观察订阅代次已失效".into());
        }
        let client = state.active.get(cycle).ok_or("观察周期未运行")?;
        Ok(client.subscribe())
    }

    pub fn shutdown_generation(&self, generations: (u64, u64)) {
        if let Ok(mut state) = self.state.lock() {
            if state.generation == Some(generations) {
                for (cycle, _) in std::mem::take(&mut state.active) {
                    state.retired.insert((generations, cycle));
                }
                state.generation = None;
            }
        }
    }

    pub fn shutdown(&self) {
        if let Ok(mut state) = self.state.lock() {
            for (cycle, _) in std::mem::take(&mut state.active) {
                if let Some(generation) = state.generation {
                    state.retired.insert((generation, cycle));
                }
            }
            state.generation = None;
        }
    }
}

/// 私有工作进程：启动凭据认证一次，单个 stdout 写入器持续发送材料和异步控制回执。
pub fn dispatch() -> Option<Result<(), String>> {
    std::env::args()
        .any(|a| a == "--screen-observation-worker")
        .then(serve)
}
fn serve() -> Result<(), String> {
    let token = std::env::var("ASONAI_OBSERVATION_TOKEN").map_err(|_| "缺少观察启动凭据")?;
    std::env::remove_var("ASONAI_OBSERVATION_TOKEN");
    if token.len() < 32 {
        return Err("观察启动凭据无效".into());
    }
    let manager = Arc::new(ObservationManager::default());
    manager.activate_generation((1, 1));
    let (sender, mut replies) =
        tokio::sync::mpsc::channel::<(Value, Option<ObservationSubscription>)>(8);
    let control = manager.clone();
    std::thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let mut input = std::io::stdin().lock();
            let mut opened = false;
            loop {
                let mut prefix = [0; 4];
                match input.read_exact(&mut prefix) {
                    Ok(()) => (),
                    Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
                    Err(e) => return Err(e.to_string()),
                };
                let size = u32::from_le_bytes(prefix) as usize;
                if !(2..=16384).contains(&size) {
                    return Err("观察控制头超限".into());
                }
                let mut bytes = vec![0; size];
                input.read_exact(&mut bytes).map_err(|e| e.to_string())?;
                let h: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                if !opened
                    && (h["token"] != token
                        || h["operation"] != ObservationClient::open_operation(&h))
                {
                    return Err("观察启动验证失败".into());
                }
                let outcome = control.execute(Path::new(""), (1, 1), h.clone());
                let subscription = if !opened && outcome.is_ok() {
                    opened = true;
                    Some(control.subscribe((1, 1), h["cycle_id"].as_str().unwrap())?)
                } else {
                    None
                };
                if h["operation"] != "ack" {
                    let reply = match outcome {
                        Ok(value) => {
                            json!({"kind":"reply","request_id":h["request_id"],"ok":true,"result":value,"payload_bytes":0})
                        }
                        Err(error) => {
                            json!({"kind":"reply","request_id":h["request_id"],"ok":false,"error":error,"payload_bytes":0})
                        }
                    };
                    if sender.blocking_send((reply, subscription)).is_err() {
                        break;
                    }
                } else {
                    outcome?;
                }
                if h["operation"] == "stop" {
                    break;
                }
            }
            Ok(())
        })();
        control.shutdown();
        if let Err(error) = result {
            eprintln!("{error}");
        }
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    runtime.block_on(async {
        let mut output=std::io::stdout().lock();let mut subscription:Option<ObservationSubscription>=None;
        loop {
            let packet=if let Some(active)=&mut subscription {
                tokio::select!{biased;
                    reply=replies.recv()=>match reply{Some((header,next))=>{if next.is_some(){subscription=next;}ObservationPacket{header,data:vec![]}},None=>break},
                    packet=active.next_packet()=>match packet?{Some(packet)=>packet,None=>{subscription=None;continue;}},
                }
            } else {match replies.recv().await{Some((header,next))=>{subscription=next;ObservationPacket{header,data:vec![]}},None=>break}};
            output.write_all(&packet.encode()?).and_then(|_|output.flush()).map_err(|e|e.to_string())?;
        }Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_screen::{OBSERVATION_HEIGHT, OBSERVATION_WIDTH};
    use std::fs;

    #[test]
    fn independent_watch_configuration_validates_full_source_color_and_single_mode() {
        let rows=parse_watch_regions(&json!([{ "name":"full","algorithm":"scene" },
            {"name":"subtitle","algorithm":"adaptive","focus_color":"#ffaa00","color_tolerance":18,"x":12,"y":30,"width":90,"height":12,"reference_width":120,"reference_height":60}])).unwrap();
        assert!(rows[0].get("x").is_none());
        assert_eq!(rows[1]["focus_color"],"#ffaa00");
        for invalid in [json!([{"name":"scene","algorithm":"scene","focus_color":"#ffffff"}]),
            json!([{"name":"scene","algorithm":"scene","width":100}]),
            json!([{"name":"scene","algorithm":"scene"},{"name":"old","x":0,"y":0,"width":1,"height":1,"reference_width":1,"reference_height":1}])] {
            assert!(parse_watch_regions(&invalid).is_err());
        }
        assert!(parse_watch_regions(&json!([{"name":"subtitle","algorithm":"adaptive","focus_color":"#ffffff"}])).is_ok());
    }

    #[test]
    fn implicit_candidate_is_not_flushed_after_explicit_control_during_idle() {
        struct Source(mpsc::Receiver<ObservationFrame>);
        impl CaptureSource for Source {
            fn capture(&mut self)->Result<Option<ObservationFrame>,String> { Ok(self.0.try_recv().ok()) }
        }
        let (sender,receiver)=mpsc::channel();
        let mut client=ObservationClient::start_with_factory(Path::new("unused"),"change-idle",false,None,Detection::Scene,move||Ok(Source(receiver))).unwrap();
        let sample=|time,canvas|ObservationFrame {rgb:if canvas { vec![70;OBSERVATION_WIDTH*OBSERVATION_HEIGHT*3] } else { Vec::new() },
            original:Some(crate::native_screen::OriginalFrame {rgb:vec![70;64*32*3].into(),width:64,height:32}),captured_at:100.+time as f64/1e6,
            device_time_us:time,monitor_key:"same".into(),monitor_bounds:[0,0,64,32]};
        sender.send(sample(1_000_000,true)).unwrap();
        let until=Instant::now()+Duration::from_secs(5);
        while client.shared.status(0).unwrap()["last_sample_device_time_us"]!=1_000_000 {
            assert!(Instant::now()<until);std::thread::sleep(Duration::from_millis(5));
        }
        let scoped=json!([{"name":"caption","algorithm":"adaptive","x":4,"y":6,"width":16,"height":8,"reference_width":64,"reference_height":32}]);
        client.request(json!({"operation":"watch_regions","watch_regions":scoped})).unwrap();
        std::thread::sleep(Duration::from_millis(650));
        assert_eq!(client.shared.status(0).unwrap()["sequence"],0);
        assert!(client.shared.delivery.lock().unwrap().images.is_empty());
        sender.send(sample(2_000_000,false)).unwrap();
        loop {
            if !client.shared.delivery.lock().unwrap().images.is_empty() { break; }
            assert!(Instant::now()<until);std::thread::sleep(Duration::from_millis(10));
        }
        client.stop();
        let delivery=client.shared.delivery.lock().unwrap();
        assert_eq!(delivery.images.len(),1);
        assert_eq!(delivery.images[0].metadata["watch_region"]["name"],"caption");
        assert_eq!(delivery.images[0].metadata["width"],16);
    }

    #[test]
    fn explicit_watch_control_updates_actual_geometry_and_limits_snapshot() {
        struct Source(mpsc::Receiver<ObservationFrame>);
        impl CaptureSource for Source {
            fn capture(&mut self)->Result<Option<ObservationFrame>,String> { Ok(self.0.try_recv().ok()) }
        }
        let (sender,receiver)=mpsc::channel();
        let first=json!({"name":"subtitle","algorithm":"adaptive","x":0,"y":0,"width":32,"height":16,"reference_width":64,"reference_height":32});
        let mut client=ObservationClient::start_with_factory_regions(Path::new("unused"),"scoped",false,None,Detection::Scene,vec![first],move||Ok(Source(receiver))).unwrap();
        let mut rgb=vec![0;64*32*3];
        for y in 0..32 { for x in 0..64 { let p=(y*64+x)*3;rgb[p..p+3].fill(x as u8); } }
        sender.send(ObservationFrame {rgb:Vec::new(),original:Some(crate::native_screen::OriginalFrame {rgb:rgb.into(),width:64,height:32}),captured_at:100.,device_time_us:1_000_000,monitor_key:"synthetic".into(),monitor_bounds:[0,0,64,32]}).unwrap();
        let until=Instant::now()+Duration::from_secs(5);
        while client.shared.status(0).unwrap()["watch_region_details"][0]["actual_width"]!=32 {
            assert!(Instant::now()<until);std::thread::sleep(Duration::from_millis(10));
        }
        let second=json!({"name":"subtitle","algorithm":"adaptive","x":8,"y":4,"width":16,"height":8,"reference_width":64,"reference_height":32});
        let other=json!({"name":"other","algorithm":"scene","x":32,"y":0,"width":16,"height":16,"reference_width":64,"reference_height":32});
        let state=client.request(json!({"operation":"watch_regions","watch_regions":[second,other]})).unwrap();
        assert_eq!(state["watch_region_details"][0]["source_bounds"],json!([8,4,24,12]));
        assert_eq!(state["watch_region_details"][0]["actual_width"],16);
        assert!(client.request(json!({"operation":"snapshot","snapshot_id":"ambiguous"})).is_err());
        assert!(client.request(json!({"operation":"snapshot","snapshot_id":"outside","name":"missing"})).is_err());
        assert!(client.request(json!({"operation":"snapshot","snapshot_id":"inside","name":"subtitle"})).is_ok());
        loop {
            if client.shared.delivery.lock().unwrap().images.iter().any(|image|image.metadata["snapshot_id"]=="inside") { break; }
            assert!(Instant::now()<until);std::thread::sleep(Duration::from_millis(10));
        }
        {
            let delivery=client.shared.delivery.lock().unwrap();
            let asset=delivery.images.iter().find(|image|image.metadata["snapshot_id"]=="inside").unwrap();
            assert_eq!(asset.metadata["width"],16);
            assert_eq!(asset.metadata["height"],8);
            assert_eq!(asset.metadata["watch_region"]["source_bounds"],json!([8,4,24,12]));
            assert!(delivery.images.iter().all(|image|image.metadata.get("watch_region").is_some()));
        }
        let empty=client.request(json!({"operation":"watch_regions","watch_regions":[]})).unwrap();
        assert_eq!(empty["watch_region_details"],json!([]));
        assert!(client.request(json!({"operation":"snapshot","snapshot_id":"no-region"})).is_err());
        client.stop();
    }

    #[test]
    fn region_detection_is_scoped_to_continuous_capture() {
        let rect = json!({"x":3,"y":5,"width":90,"height":10,"reference_width":100,"reference_height":80});
        let (plain, mode) = CaptureRegion::observation(&rect).unwrap();
        assert_eq!(mode, Detection::Scene);
        let parse = |opts: Value| {
            let mut region = rect.clone();
            region.as_object_mut().unwrap().extend(opts.as_object().unwrap().clone());
            CaptureRegion::observation(&region)
        };
        assert_eq!(parse(json!({"detection":"scene"})).unwrap().1, Detection::Scene);
        assert_eq!(parse(json!({"detection":"local"})).unwrap().1, Detection::Local { focus: None });
        let (region, mode) = parse(json!({"focus_color":"#00AaFf"})).unwrap();
        assert_eq!(region, plain);
        assert_eq!(mode, Detection::Local { focus: Some(([0, 170, 255], 32)) });
        for tolerance in [0, 127] {
            assert_eq!(parse(json!({"detection":"local","focus_color":"#ff1100","color_tolerance":tolerance})).unwrap().1,
                Detection::Local { focus: Some(([255, 17, 0], tolerance)) });
        }
        for invalid in [json!({"detection":"auto"}), json!({"detection":null}), json!({"focus_color":null}),
            json!({"focus_color":"#FFF"}), json!({"focus_color":"#12345X"}), json!({"focus_color":"ABCDEF"}),
            json!({"detection":"scene","focus_color":"#000000"}), json!({"color_tolerance":0}),
            json!({"focus_color":"#FFFFFF","color_tolerance":true}), json!({"focus_color":"#FFFFFF","color_tolerance":128}),
            json!({"other":42}), json!({"x":11,"detection":"local"})] {
            assert!(parse(invalid.clone()).is_err(), "不应受理 {invalid}");
        }
        let mut focused = rect.clone();
        focused["focus_color"] = json!("#ff0000");
        assert!(serde_json::from_value::<CaptureRegion>(focused.clone()).is_err());
        assert_ne!(ObservationClient::selection(&json!({"region":rect})),
            ObservationClient::selection(&json!({"region":focused})));
    }

    #[test]
    fn focused_capture_sends_only_selected_colors_transitions_and_retains_original_image() {
        struct Strip { index: u64, idle: bool }
        impl CaptureSource for Strip {
            fn capture(&mut self) -> Result<Option<ObservationFrame>, String> {
                let n = self.index;
                if self.idle {
                    self.idle = false;
                    return Ok(None);
                }
                self.index += 1;
                self.idle = matches!(n, 0 | 2);
                if n >= 6 { return Ok(None); }
                let mut rgb = vec![30 + 20 * n as u8; OBSERVATION_WIDTH * OBSERVATION_HEIGHT * 3];
                if (2..5).contains(&n) {
                    for y in 280..285 {
                        let start = (y * OBSERVATION_WIDTH + 520) * 3;
                        for pixel in rgb[start..start + 15].chunks_exact_mut(3) {
                            pixel.copy_from_slice(&[220, 45, 38]);
                        }
                    }
                }
                Ok(Some(ObservationFrame {
                    original: None,
                    rgb, device_time_us: 1_000_000 + n * 83_333,
                    captured_at: 1_700_000_000. + n as f64 / 12.,
                    monitor_key: "strip".into(), monitor_bounds: [0, 0, 720, 64],
                }))
            }
        }
        let (_, detection) = CaptureRegion::observation(&json!({
            "x":0,"y":0,"width":720,"height":64,"reference_width":720,"reference_height":64,
            "focus_color":"#DC2D26","color_tolerance":0
        })).unwrap();
        let mut client = ObservationClient::start_with_factory(Path::new("unused"), "status-strip",
            false, None, detection, || Ok(Strip { index: 0, idle: false })).unwrap();
        let until = Instant::now() + Duration::from_secs(5);
        while client.shared.delivery.lock().unwrap().images.len() < 3 {
            assert!(Instant::now() < until, "未收到状态灯出现和消失的原始画面");
            std::thread::sleep(Duration::from_millis(10));
        }
        client.stop();
        let delivery = client.shared.delivery.lock().unwrap();
        let times = delivery.images.iter().map(|image| {
            let frames = image.metadata["frames"].as_array().unwrap();
            assert_eq!(frames.len(), 1);
            frames[0]["device_time_us"].as_u64().unwrap()
        }).collect::<Vec<_>>();
        assert_eq!(times, [1_000_000, 1_166_666, 1_416_665]);
        assert_eq!(delivery.images[1].metadata["frames"][0]["via"], "focus_color");
        // 无帧后仅变背景不留帧，真实变化不跨无帧区间继承时间覆盖。
        for pair in delivery.images.iter().collect::<Vec<_>>().windows(2) {
            assert_ne!(pair[0].metadata["segment_id"], pair[1].metadata["segment_id"]);
            assert_eq!(pair[1].metadata["coverage_window"]["device_from_us"],
                       pair[1].metadata["coverage_window"]["device_to_us"]);
        }
    }

    #[test]
    fn idle_capture_keeps_session_and_recovery_clears_error_without_replaying_frames() {
        struct Source {
            input: mpsc::Receiver<Result<Option<ObservationFrame>, String>>,
            suspended: Arc<AtomicU64>,
        }
        impl CaptureSource for Source {
            fn capture(&mut self) -> Result<Option<ObservationFrame>, String> {
                self.input.try_recv().unwrap_or(Ok(None))
            }
            fn suspend(&mut self) { self.suspended.fetch_add(1, Ordering::Relaxed); }
        }
        fn wait_for(client: &ObservationClient, check: impl Fn(&Value) -> bool) -> Value {
            let until = Instant::now() + Duration::from_secs(5);
            loop {
                let state = client.shared.status(0).unwrap();
                if check(&state) { return state; }
                assert!(Instant::now() < until, "观察状态未达到预期：{state}");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        let (input, received) = mpsc::channel();
        let suspended = Arc::new(AtomicU64::new(0));
        let source_suspended = suspended.clone();
        let mut client = ObservationClient::start_with_factory(Path::new("unused"), "idle", false, None, Detection::Scene,
            move || Ok(Source { input: received, suspended: source_suspended })).unwrap();
        // 超过原两秒超时仍无新帧：会话持续、无错误、无伪造材料或采集水位。
        std::thread::sleep(Duration::from_millis(2200));
        let state = client.shared.status(0).unwrap();
        assert_eq!(state["state"], "running");
        assert!(state["error"].is_null());
        assert_eq!(state["sequence"], 0);
        assert_eq!(suspended.load(Ordering::Relaxed), 0);
        assert!(client.shared.delivery.lock().unwrap().images.is_empty());
        let frame = |time| ObservationFrame {
                    original: None,
            rgb: vec![30; OBSERVATION_WIDTH * OBSERVATION_HEIGHT * 3],
            captured_at: 1_700_000_000. + time as f64 / 1_000_000.,
            device_time_us: time, monitor_key: "same-window".into(), monitor_bounds: [0, 0, 1050, 600],
        };
        input.send(Ok(Some(frame(1_000_000)))).unwrap();
        wait_for(&client, |s| s["sequence"].as_u64().unwrap() == 1 && s["pending_image_bytes"].as_u64().unwrap() > 0);
        input.send(Err("捕获设备失效".into())).unwrap();
        wait_for(&client, |s| s["error"] == "捕获设备失效");
        assert_eq!(suspended.load(Ordering::Relaxed), 1);
        std::thread::sleep(Duration::from_millis(250));
        assert_eq!(client.shared.status(0).unwrap()["sequence"], 1);
        input.send(Ok(Some(frame(90_000_000)))).unwrap();
        let recovered = wait_for(&client, |s| s["sequence"] == 2 && s["error"].is_null()
            && client.shared.delivery.lock().unwrap().images.len() == 2);
        assert!(recovered.as_object().unwrap().contains_key("error"), "恢复必须传显式空值清理接收端旧错误");
        assert_eq!(recovered["gap_ranges"][0]["reason"], "capture_unavailable");
        assert!(recovered["gap_ranges"][0]["to"].is_number());
        let delivery = client.shared.delivery.lock().unwrap();
        let before = &delivery.images[0].metadata;
        let after = &delivery.images[1].metadata;
        assert_ne!(before["segment_id"], after["segment_id"]);
        assert_eq!(after["coverage_window"]["device_from_us"], 90_000_000u64);
        assert_eq!(after["coverage_window"]["device_to_us"], 90_000_000u64);
        drop(delivery);
        // 恢复后静止也不重新投递旧图，不再触发 suspend。
        std::thread::sleep(Duration::from_millis(250));
        assert_eq!(client.shared.status(0).unwrap()["sequence"], 2);
        assert_eq!(suspended.load(Ordering::Relaxed), 1);
        input.send(Ok(Some(frame(120_000_000)))).unwrap();
        wait_for(&client, |s| s["sequence"] == 3 && client.shared.delivery.lock().unwrap().images.len() == 3);
        let delivery = client.shared.delivery.lock().unwrap();
        let resumed = &delivery.images[2].metadata;
        assert_ne!(resumed["segment_id"], delivery.images[1].metadata["segment_id"]);
        assert_eq!(resumed["coverage_window"]["device_from_us"], 120_000_000u64);
        assert_eq!(resumed["coverage_window"]["device_to_us"], 120_000_000u64);
        drop(delivery);
        client.stop();
    }

    #[test]
    fn large_image_chunks_alternate_with_program_audio_without_waiting_for_the_image() {
        let notify = Arc::new(tokio::sync::Notify::new());
        let audio = AudioQueue::fixture(notify.clone(), vec![1; 96_000]);
        let image = Image {
            sequence: 1,
            metadata: json!({"asset_id":"picture"}),
            data: Arc::from(vec![2; CHUNK_BYTES * 3]),
        };
        let shared = Arc::new(Shared {
            delivery: Mutex::new(Delivery {
                state: json!({"cycle_id":"fair","sequence":1}),
                images: VecDeque::from([image]),
                bytes: CHUNK_BYTES * 3,
                ack_image: 0,
                ack_audio: 0,
                revision: 1,
            }),
            enabled: AtomicBool::new(true),
            stop: AtomicBool::new(false),
            reset: AtomicU64::new(0),
            image_capacity: AtomicBool::new(false),
            subscriber: AtomicU64::new(0),
            capacity: Condvar::new(),
            notify,
            audio: Some(audio),
        });
        let mut client = ObservationClient {
            shared,
            threads: vec![],
            audio: None,
            cycle_id: "fair".into(),
            selection: Value::Null,
            snapshots: mpsc::sync_channel(1).0,
        };
        let mut subscription = client.subscribe();
        let mut received = vec![];
        for _ in 0..5 {
            let packet = subscription.try_next().unwrap().unwrap();
            assert!(packet.data.len() <= CHUNK_BYTES);
            received.push((
                packet.header["kind"].clone(),
                packet.header["offset"].clone(),
            ));
        }
        assert_eq!(
            received,
            vec![
                (json!("image"), json!(0)),
                (json!("audio"), json!(0)),
                (json!("image"), json!(CHUNK_BYTES)),
                (json!("audio"), json!(CHUNK_BYTES)),
                (json!("image"), json!(CHUNK_BYTES * 2))
            ]
        );
        // 静止画面下，程序音状态独立交付，不重复发送未变化的状态。
        let first = subscription.try_next().unwrap().unwrap();
        assert_eq!(first.header["state"]["audio"]["pending"], 1);
        assert!(subscription.try_next().unwrap().is_none());
        client.shared.acknowledge(1, 1).unwrap();
        let next = subscription.try_next().unwrap().unwrap();
        assert_eq!(next.header["state"]["audio"]["pending"], 0);
        assert!(subscription.try_next().unwrap().is_none());
        client.stop();
    }

    #[test]
    fn selection_tracks_moved_resized_window_from_original_reference() {
        let region = CaptureRegion {
            x: 25,
            y: 40,
            width: 50,
            height: 20,
            reference_width: 100,
            reference_height: 80,
        };
        assert_eq!(region.bounds([0, 0, 100, 80]).unwrap(), [25, 40, 75, 60]);
        assert_eq!(
            region.bounds([-300, 60, -100, 220]).unwrap(),
            [-250, 140, -150, 180]
        );
        assert_eq!(region.bounds([0, 0, 100, 80]).unwrap(), [25, 40, 75, 60]);
        assert!(CaptureRegion { x: 51, ..region }
            .bounds([0, 0, 100, 80])
            .is_err());
    }

    fn synthetic(root: &Path, cycle: &str) -> ObservationClient {
        let mut n = 0u64;
        ObservationClient::start_with_capture(root, cycle, move || {
            n += 1;
            let second = n > 5;
            Ok(ObservationFrame {
                    original: None,
                rgb: vec![
                    if second { 220 } else { 30 };
                    OBSERVATION_WIDTH * OBSERVATION_HEIGHT * 3
                ],
                captured_at: 1_700_000_000. + n as f64 / 12.,
                device_time_us: n * 83333,
                monitor_key: if second { "right" } else { "left" }.into(),
                monitor_bounds: if second {
                    [0, 0, 1920, 1080]
                } else {
                    [-1920, 0, 0, 1080]
                },
            })
        })
        .unwrap()
    }

    #[tokio::test]
    async fn synthetic_capture_stream_preserves_monitor_segments_and_reconnect_identity_without_files(
    ) {
        let root =
            std::env::temp_dir().join(format!("observation-stream-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let mut client = synthetic(&root, "stream");
        let mut subscription = client.subscribe();
        let mut images = vec![];
        let until = tokio::time::Instant::now() + Duration::from_secs(5);
        while images.len() < 2 {
            let packet = tokio::time::timeout_at(until, subscription.next_packet())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if packet.header["kind"] == "image" && packet.header["offset"] == 0 {
                images.push(packet);
            }
        }
        assert_ne!(
            images[0].header["metadata"]["segment_id"],
            images[1].header["metadata"]["segment_id"]
        );
        assert!(images[0].data.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(images[0].header["metadata"]["coverage_window"].is_object());
        assert!(images[0].header["metadata"].get("audio_strip").is_none());
        // 重连复用尚未确认的同一拼图身份和字节；不重新采集或重拼。
        let mut reconnect = client.subscribe();
        assert!(
            subscription.is_closed(),
            "新传输所有者应立即结束旧订阅，不能重连争抢"
        );
        let replay = reconnect.next_packet().await.unwrap().unwrap();
        assert_eq!(replay.header, images[0].header);
        assert_eq!(replay.data, images[0].data);
        let sequence = images[0].header["sequence"].as_u64().unwrap();
        client
            .request(json!({"operation":"ack","image":sequence,"audio":0}))
            .unwrap();
        assert_eq!(client.shared.delivery.lock().unwrap().images.len(), 1);
        let paused = client.request(json!({"operation":"pause"})).unwrap();
        assert_eq!(paused["gap_ranges"][0]["reason"], "manual");
        client.request(json!({"operation":"resume"})).unwrap();
        for _ in 0..70 {
            client.request(json!({"operation":"pause"})).unwrap();
            client.request(json!({"operation":"resume"})).unwrap();
        }
        let first = client
            .request(json!({"operation":"status","gap_after":0}))
            .unwrap();
        assert_eq!(first["gap_ranges"].as_array().unwrap().len(), 64);
        assert_eq!(first["gap_more"], true);
        let last = client
            .request(json!({"operation":"status","gap_after":65}))
            .unwrap();
        assert_eq!(last["gap_ranges"][0]["gap_id"], 65);
        assert_eq!(last["gap_more"], false);
        client.stop();
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn hard_exit_leaves_no_frozen_pixels_or_observation_directory() {
        const CHILD: &str = "ASONAI_TEST_OBSERVATION_MEMORY_EXIT";
        if let Some(root) = std::env::var_os(CHILD) {
            let _actor = synthetic(Path::new(&root), "crash");
            std::thread::sleep(Duration::from_millis(900));
            assert!(!_actor.shared.delivery.lock().unwrap().images.is_empty());
            assert_eq!(fs::read_dir(root).unwrap().count(), 0);
            std::process::exit(0);
        }
        let root = std::env::temp_dir().join(format!("observation-crash-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let output=std::process::Command::new(std::env::current_exe().unwrap()).args([
            "--exact","observation_client::tests::hard_exit_leaves_no_frozen_pixels_or_observation_directory","--nocapture"])
            .env(CHILD,&root).output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn two_material_window_bounds_unacknowledged_delivery_and_stop_wakes_capacity_wait() {
        // 窗口测试由接收水位驱动，不让并发采集的状态更新干扰空队列断言。
        let images = (1..=3)
            .map(|sequence| Image {
                sequence,
                metadata: json!({"id":sequence}),
                data: Arc::from(vec![sequence as u8; CHUNK_BYTES + 5]),
            })
            .collect::<VecDeque<_>>();
        let shared = Arc::new(Shared {
            delivery: Mutex::new(Delivery {
                state: json!({"cycle_id":"window","sequence":10}),
                bytes: images.iter().map(|i| i.data.len()).sum(),
                images,
                ack_image: 0,
                ack_audio: 0,
                revision: 1,
            }),
            enabled: AtomicBool::new(true),
            stop: AtomicBool::new(false),
            reset: AtomicU64::new(0),
            image_capacity: AtomicBool::new(false),
            subscriber: AtomicU64::new(0),
            capacity: Condvar::new(),
            notify: Arc::new(tokio::sync::Notify::new()),
            audio: None,
        });
        let mut client = ObservationClient {
            shared: shared.clone(),
            threads: vec![],
            audio: None,
            cycle_id: "window".into(),
            selection: Value::Null,
            snapshots: mpsc::sync_channel(1).0,
        };
        let mut sub = client.subscribe();
        for seq in 1..=2 {
            let a = sub.try_next().unwrap().unwrap();
            let b = sub.try_next().unwrap().unwrap();
            assert_eq!(a.header["sequence"], seq);
            assert_eq!(a.data.len(), CHUNK_BYTES);
            assert_eq!(b.header["offset"], CHUNK_BYTES);
        }
        let state = sub.try_next().unwrap().unwrap();
        assert_eq!(state.header["kind"], "state");
        assert!(sub.try_next().unwrap().is_none());
        shared.update(|state| state["sequence"] = json!(4));
        shared.update(|state| state["sequence"] = json!(5));
        assert_eq!(sub.try_next().unwrap().unwrap().header["state"]["sequence"], 5);
        assert!(sub.try_next().unwrap().is_none());
        shared.acknowledge(1, 0).unwrap();
        assert_eq!(sub.try_next().unwrap().unwrap().header["sequence"], 3);
        assert!(shared.acknowledge(99, 0).is_err());
        // 模拟拼图队列容量暂停；停止必须唤醒其条件等待，不依赖网络确认。
        shared.image_capacity.store(true, Ordering::Release);
        let (entered, waiting) = mpsc::sync_channel(1);
        let pending = shared.clone();
        client.threads.push(std::thread::spawn(move || {
            let mut d = pending.delivery.lock().unwrap();
            entered.send(()).unwrap();
            while !pending.stop.load(Ordering::Acquire) {
                d = pending.capacity.wait(d).unwrap();
            }
        }));
        waiting.recv_timeout(Duration::from_secs(1)).unwrap();
        client.stop();
        assert!(sub.is_closed());
    }

    #[test]
    fn retired_connection_and_cycle_cannot_reopen_or_stop_new_observation() {
        let root = std::env::temp_dir().join(format!(
            "observation-generation-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let manager = ObservationManager::default();
        manager.activate_generation((2, 3));
        let mut sequence = 0u64;
        let client = ObservationClient::start_with_capture(&root, "current", move || {
            sequence += 1;
            Ok(ObservationFrame {
                    original: None,
                rgb: vec![80; OBSERVATION_WIDTH * OBSERVATION_HEIGHT * 3],
                captured_at: 1700000000. + sequence as f64 / 12.,
                device_time_us: sequence * 83333,
                monitor_key: "synthetic".into(),
                monitor_bounds: [0, 0, 1920, 1080],
            })
        })
        .unwrap();
        manager.state.lock().unwrap().active.insert("current".into(), client);
        assert!(manager
            .execute(
                &root,
                (1, 1),
                json!({"operation":"open", "cycle_id":"late"})
            )
            .is_err());
        manager.shutdown_generation((1, 1));
        assert_eq!(
            manager
                .execute(
                    &root,
                    (2, 3),
                    json!({"operation":"status", "cycle_id":"current"})
                )
                .unwrap()["cycle_id"],
            "current"
        );
        manager
            .execute(
                &root,
                (2, 3),
                json!({"operation":"stop", "cycle_id":"current"}),
            )
            .unwrap();
        assert!(manager
            .execute(
                &root,
                (2, 3),
                json!({"operation":"open", "cycle_id":"current"})
            )
            .is_err());
        manager.activate_generation((3, 4));
        manager.shutdown_generation((2, 3));
        assert_eq!(manager.state.lock().unwrap().generation, Some((3, 4)));
        manager.shutdown_generation((3, 4));
        assert!(manager
            .execute(
                &root,
                (3, 4),
                json!({"operation":"open", "cycle_id":"another"})
            )
            .is_err());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir(root).unwrap();
    }
}
