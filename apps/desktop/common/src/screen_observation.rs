//! 客户端原生观察核心：同一进程内评分、筛帧和封图，无脚本运行时或像素进程间传输。
mod core;
mod cuts;
mod detector;
mod image;
pub use image::encode as encode_rgb_png; // 无损编码原始像素，供主动选图共用。
mod local;
mod watch;
pub(crate) use watch::WatchRegion;
#[cfg(test)]
pub(crate) mod audio_strip;
#[cfg(test)]
mod tests;

use core::ObservationCore;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::Arc,
};

pub const OBSERVATION_WIDTH: usize = 1260; // OBSERVATION_WIDTH（标准画布宽度）。
pub const OBSERVATION_HEIGHT: usize = 720; // OBSERVATION_HEIGHT（标准画布高度）。
const MAX_HEADER: usize = 16384; // MAX_HEADER（兼容交付控制头字节上限）。
const BUFFER_BYTES: usize = 64 * 1024 * 1024; // BUFFER_BYTES（观察缓冲总预算）。
pub const UPSTREAM_LICENSE: &str =
    include_str!("../../../../modules/screen-observation/vendor/LICENSE"); // UPSTREAM_LICENSE（上游许可证原文）。
pub const UPSTREAM_NOTICE: &str =
    include_str!("../../../../modules/screen-observation/vendor/NOTICE"); // UPSTREAM_NOTICE（上游版权与声明原文）。

/// Detection（持续观察的选帧方式），每次采集独立持有，未指定时沿用场景检测。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Detection {
    #[default]
    Scene, // Scene（场景切换与积分留帧）。
    Local { focus: Option<([u8; 3], u8)> }, // Local（局部变化，可指定专注色与容差）。
}

pub struct Frame {
    pub rgb: Vec<u8>,          // rgb（红绿蓝原始像素，转移所有权而非再次复制）。
    pub t: f64,                // t（从采集段起点计算的设备单调秒）。
    pub captured_at: f64,      // captured_at（采集墙钟秒）。
    pub device_time_us: u64,   // device_time_us（设备单调微秒）。
    pub monitor_bounds: Value, // monitor_bounds（采集显示器物理边界，缺省为空）。
}

pub struct WorkerPacket {
    pub header: Value,   // header（兼容现有二进制交付协议的控制头）。
    pub data: Arc<[u8]>, // data（共享图片所有权，交付重试不复制整图）。
}

/// NativeWorker（原生算法宿主）：不创建子进程或额外线程。
pub struct NativeWorker {
    core: ObservationCore, // core（独立于消费速度的筛帧与队列状态）。
    serial: u64,           // serial（自动生成的控制请求序号）。
}

impl NativeWorker {
    pub fn start(_root: &Path, cycle_id: &str) -> Result<Self, String> {
        Self::with_detection(cycle_id, Detection::Scene)
    }

    pub(crate) fn with_detection(cycle_id: &str, detection: Detection) -> Result<Self, String> {
        let core = ObservationCore::with_detection(
            cycle_id,
            OBSERVATION_WIDTH,
            OBSERVATION_HEIGHT,
            BUFFER_BYTES,
            detection,
        )?;
        Ok(Self {
            core,
            serial: 0,
        })
    }

    /// 同一窗口暂时没有合成帧时，局部模式只重开时间覆盖，不把无关刷新当成新基准。
    pub(crate) fn begin_capture_segment(&mut self, idle_only: bool) -> Result<(), String> {
        self.core.begin_capture_segment(idle_only)
    }

    pub(crate) fn suppress_implicit(&mut self) { self.core.suppress_implicit(); }

    /// 仅替换画布内的跟踪框，不触碰主场景的候选、交付水位或历史。
    pub(crate) fn watch_regions(&mut self, regions: &[WatchRegion], width: usize, height: usize, explicit: bool) -> Result<Vec<WorkerPacket>, String> {
        self.core.watch_regions(regions, width, height, explicit)?;
        let mut packets=self.core.drain_ready();
        packets.push(self.completed(Value::Null));
        Ok(packets)
    }

    /// push_frame（帧所有权移交）：生产逐帧路径不经过控制头序列化或像素复制。
    pub fn push_frame(&mut self, frame: Frame) -> Result<Vec<WorkerPacket>, String> {
        self.push_source(frame,None)
    }

    pub(crate) fn push_source(&mut self, frame: Frame, original: Option<&crate::native_screen::OriginalFrame>) -> Result<Vec<WorkerPacket>, String> {
        self.core.push_source(frame,original)?;
        let mut packets = self.core.drain_ready();
        packets.push(self.completed(Value::Null));
        Ok(packets)
    }

    pub(crate) fn snapshot(&mut self, frame: Frame, width: usize, height: usize, info: Value, id: String) -> Result<Vec<WorkerPacket>,String> {
        self.core.snapshot(frame,width,height,info,id)?;
        let mut packets=self.core.drain_ready();
        packets.push(self.completed(Value::Null));
        Ok(packets)
    }

    /// 沿既有空闲封图时机确认剩余候选，时间和像素仍来自原采集帧。
    pub fn flush_pending(&mut self) -> Result<Vec<WorkerPacket>, String> {
        self.core.flush_pending()?;
        Ok(self.core.drain_ready())
    }

    pub fn request(&mut self, header: Value, data: &[u8]) -> Result<Vec<WorkerPacket>, String> {
        let mut packets = Vec::new();
        self.request_with(header, data, |packet| {
            packets.push(packet);
            Ok(())
        })?;
        Ok(packets)
    }

    /// request_with（逐图交付）：内存封图和原图通过共享指针复用。
    pub fn request_with(
        &mut self,
        header: Value,
        data: &[u8],
        mut receive: impl FnMut(WorkerPacket) -> Result<(), String>,
    ) -> Result<(), String> {
        if !header.is_object()
            || serde_json::to_vec(&header)
                .map_err(|e| e.to_string())?
                .len()
                > MAX_HEADER
            || data.len() > OBSERVATION_WIDTH * OBSERVATION_HEIGHT * 3
        {
            return Err("观察请求形状无效".into());
        }
        self.serial = self.serial.checked_add(1).ok_or("观察请求序号耗尽")?;
        let id = match header.get("request_id") {
            Some(Value::String(value)) if !value.is_empty() && value.len() <= 128 => value.clone(),
            Some(_) => return Err("观察请求标识无效".into()),
            None => format!("native-{}", self.serial),
        };
        let status = self.core.status();
        if header
            .get("cycle_id")
            .is_some_and(|v| *v != status["cycle_id"])
        {
            return Err("观察周期不匹配或已失效".into());
        }
        if status["state"] == "closed" {
            return Err("观察周期已失效".into());
        }
        let operation = header["operation"].as_str().ok_or("缺少观察操作")?;
        if operation != "frame" && !data.is_empty() {
            return Err("控制操作不能携带像素".into());
        }
        match operation {
            "frame" => self.core.push(Frame {
                rgb: data.to_vec(),
                t: header["t"].as_f64().ok_or("采集相对时间无效")?,
                captured_at: header["captured_at"].as_f64().ok_or("采集墙钟无效")?,
                device_time_us: header["device_time_us"]
                    .as_u64()
                    .ok_or("设备采集时间无效")?,
                monitor_bounds: header["monitor_bounds"].clone(),
            })?,
            "freeze" => {
                let through = match header.get("through_seq") {
                    None => None,
                    Some(v) => Some(v.as_u64().ok_or("冻结序号上界无效")?),
                };
                let batch = self.core.freeze(&id, through)?;
                for asset in &batch.assets {
                    receive(WorkerPacket {
                        header: json!({"event":"asset","request_id":id,
                        "asset":asset.metadata,"payload_bytes":asset.data.len()}),
                        data: asset.data.clone(),
                    })?;
                }
            }
            "acknowledge" => {
                self.core.acknowledge(&id);
            }
            "restore" => {
                self.core.restore(&id);
            }
            "pause" => self.core.pause(),
            "resume" => self.core.resume()?,
            "segment" => self.core.begin_segment()?,
            "stop" => self.core.close(),
            "status" => (),
            _ => return Err("不支持的观察操作".into()),
        }
        for packet in self.core.drain_ready() {
            receive(packet)?;
        }
        receive(self.completed(json!(id)))
    }

    fn completed(&self, request: Value) -> WorkerPacket {
        WorkerPacket {
            header: json!({"event":"completed","request_id":request,"status":self.core.status(),"payload_bytes":0}),
            data: Arc::from([]),
        }
    }
}

impl Drop for NativeWorker {
    fn drop(&mut self) {
        self.core.close();
    }
}
