//! Windows 播放音采集，复用麦克风的采样转换与设备时钟。
use crate::{
    device_audio::endpoint_id_from_device,
    wasapi_capture::{
        drain_capture_packets, parse_mix_format, CaptureFrame, CapturePacketTiming,
        Pcm16CaptureConverter, FRAME_SAMPLES, TARGET_RATE,
    },
};
use std::{
    collections::VecDeque,
    ffi::c_void,
    mem::{size_of, ManuallyDrop},
    ptr,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex, OnceLock, TryLockError,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::HANDLE as ComHandle,
    Media::Audio::{
        eConsole, eRender, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK,
        AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
        AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        WAVEFORMATEX,
    },
    System::{
        Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IAgileObject,
            IAgileObject_Impl,
            StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0},
            BLOB, CLSCTX_ALL, COINIT_MULTITHREADED,
        },
        Variant::VT_BLOB,
    },
};
use windows_core::{implement, Interface, Ref, HRESULT};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{CreateEventW, WaitForSingleObject},
};

const PROCESS_SAMPLE_RATE: u32 = 44_100; // PROCESS_SAMPLE_RATE（虚拟回环原始采样率）。
const PROCESS_GAP_US: u64 = 5_000; // PROCESS_GAP_US（相邻包的时间偏差达到半个典型音频包时标记断点）。

#[derive(Default)]
struct ProcessTimeline {
    next_sample: u64,
    next_time_us: Option<u64>,
}

impl ProcessTimeline {
    fn normalize(&mut self, mut timing: CapturePacketTiming, frames: u32) -> CapturePacketTiming {
        // Windows 虚拟回环的设备采样位置可能始终为零。按包累加样本，用系统单调时间检测间断。
        timing.position = self.next_sample;
        self.next_sample += u64::from(frames);
        if let Some(expected) = self.next_time_us {
            if timing.device_time_us == 0 {
                timing.device_time_us = expected;
            } else if timing.device_time_us.abs_diff(expected) >= PROCESS_GAP_US {
                timing.discontinuity = true;
            }
        }
        if timing.device_time_us != 0 {
            self.next_time_us = Some(
                timing.device_time_us
                    + u64::from(frames) * 1_000_000 / u64::from(PROCESS_SAMPLE_RATE),
            );
        }
        timing
    }
}

struct AudioApartment;

impl Drop for AudioApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct EventHandle(HANDLE);

impl Drop for EventHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
struct ActivationComplete {
    ready: mpsc::SyncSender<()>,
    _params: Arc<AUDIOCLIENT_ACTIVATION_PARAMS>, // 激活回调结束前保持系统参数存活。
}

impl IAgileObject_Impl for ActivationComplete_Impl {}

impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationComplete_Impl {
    fn ActivateCompleted(
        &self,
        _: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows_core::Result<()> {
        let _ = self.ready.try_send(());
        Ok(())
    }
}

fn activate_process(process_id: u32, include: bool) -> Result<IAudioClient, String> {
    let mode = if include {
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
    } else {
        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
    };
    let params = Arc::new(AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: process_id,
                ProcessLoopbackMode: mode,
            },
        },
    });
    let (ready, result) = mpsc::sync_channel(1);
    let handler: IActivateAudioInterfaceCompletionHandler = ActivationComplete {
        ready,
        _params: Arc::clone(&params),
    }
    .into();
    // VT_BLOB（借用的参数缓冲）由回调中的 Arc 持有，不能交给 PropVariantClear 释放。
    let variant = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: Arc::as_ptr(&params).cast::<u8>().cast_mut(),
                    },
                },
            }),
        },
    });
    let operation = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*variant),
            &handler,
        )
    }
    .map_err(|e| format!("无法激活系统进程回环：{e}"))?;
    result
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| "系统进程回环激活超时")?;
    let mut status = HRESULT(0);
    let mut interface = None;
    unsafe { operation.GetActivateResult(&mut status, &mut interface) }
        .and_then(|()| status.ok())
        .map_err(|e| format!("系统进程回环未就绪：{e}"))?;
    interface
        .ok_or("系统进程回环未返回音频接口")?
        .cast()
        .map_err(|e| format!("系统进程回环接口无效：{e}"))
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct PlaybackEndpoint {
    pub kind: &'static str, // kind（进程树、设备全局混音或默认播放端点）。
    pub id: String,         // id（目标进程编号、全局标识或播放端点编号）。
}

pub(crate) struct PlaybackLoopback {
    client: IAudioClient,
    capture: IAudioCaptureClient,
    event: EventHandle,
    converter: Pcm16CaptureConverter,
    process_timeline: Option<ProcessTimeline>,
    enumerator: Option<IMMDeviceEnumerator>,
    pub endpoint: PlaybackEndpoint,
    _apartment: AudioApartment,
}

impl PlaybackLoopback {
    pub(crate) fn open(process: Option<u32>) -> Result<Self, String> {
        Self::open_inner(process, false)
    }

    /// AEC uses the whole selected output mix, including our own renderer.
    pub(crate) fn open_system() -> Result<Self, String> {
        Self::open_inner(None, true)
    }

    fn open_inner(process: Option<u32>, system: bool) -> Result<Self, String> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(|e| format!("播放回环组件初始化失败：{e}"))?;
        let apartment = AudioApartment;
        let mode = process.is_some();
        let mut enumerator = None;
        let (client, endpoint, format, mix_format) =
            match if system { Err("使用输出端点混音".into()) }
                else { activate_process(process.unwrap_or_else(std::process::id), mode) } {
                Ok(client) => {
                    // 采用系统进程回环示例的立体声 44.1 千赫兹整数格式，随后统一转换。
                    let format = WAVEFORMATEX {
                        wFormatTag: 1,
                        nChannels: 2,
                        nSamplesPerSec: PROCESS_SAMPLE_RATE,
                        nAvgBytesPerSec: PROCESS_SAMPLE_RATE * 4,
                        nBlockAlign: 4,
                        wBitsPerSample: 16,
                        cbSize: 0,
                    };
                    let endpoint = match process {
                        Some(id) => PlaybackEndpoint {
                            kind: "process_tree",
                            id: id.to_string(),
                        },
                        None => PlaybackEndpoint {
                            kind: "device_mix",
                            id: "system-playback".into(),
                        },
                    };
                    (client, endpoint, format, None)
                }
                Err(error) if mode => return Err(error), // 指定窗口仅能采集已绑定的进程树。
                Err(_) => {
                    let devices: IMMDeviceEnumerator =
                        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
                            .map_err(|e| format!("播放端点枚举失败：{e}"))?;
                    let device = unsafe { devices.GetDefaultAudioEndpoint(eRender, eConsole) }
                        .map_err(|e| format!("默认播放端点不可用：{e}"))?;
                    let endpoint = PlaybackEndpoint {
                        kind: "output_endpoint",
                        id: endpoint_id_from_device(&device)?,
                    };
                    let client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
                        .map_err(|e| format!("默认播放端点激活失败：{e}"))?;
                    let raw = unsafe { client.GetMixFormat() }
                        .map_err(|e| format!("播放端点格式不可读：{e}"))?;
                    let mix = MixFormat::new(raw)?;
                    enumerator = Some(devices);
                    (client, endpoint, WAVEFORMATEX::default(), Some(mix))
                }
            };
        let mut format = format;
        let pointer = mix_format
            .as_ref()
            .map_or(&mut format as *mut WAVEFORMATEX, |mix| mix.0);
        let converter = Pcm16CaptureConverter::new(parse_mix_format(pointer)?)?;
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
            | if enumerator.is_none() {
                AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            } else {
                0
            };
        unsafe { client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, pointer, None) }
            .map_err(|e| format!("播放回环初始化失败：{e}"))?;
        let capture =
            unsafe { client.GetService() }.map_err(|e| format!("播放回环缓冲不可用：{e}"))?;
        let handle = unsafe { CreateEventW(ptr::null(), 0, 0, ptr::null()) };
        if handle.is_null() {
            return Err("无法创建播放回环事件".into());
        }
        let event = EventHandle(handle);
        unsafe { client.SetEventHandle(ComHandle(event.0)) }
            .map_err(|e| format!("无法绑定播放回环事件：{e}"))?;
        unsafe { client.Start() }.map_err(|e| format!("无法启动播放回环：{e}"))?;
        let process_timeline = enumerator.is_none().then(ProcessTimeline::default);
        Ok(Self {
            client,
            capture,
            event,
            converter,
            process_timeline,
            enumerator,
            endpoint,
            _apartment: apartment,
        })
    }

    pub(crate) fn poll(
        &mut self,
        emit: impl FnMut(CaptureFrame) -> Result<(), String>,
    ) -> Result<(), String> {
        let status = unsafe { WaitForSingleObject(self.event.0, 40) };
        if status != WAIT_OBJECT_0 && status != WAIT_TIMEOUT {
            return Err("等待播放回环事件失败".into());
        }
        // 较旧的输出端点回环可能不触发事件，超时也读取包。
        drain_capture_packets(
            &self.capture,
            &mut self.converter,
            |timing, frames| match &mut self.process_timeline {
                Some(timeline) => timeline.normalize(timing, frames),
                None => timing,
            },
            emit,
        )
    }

    pub(crate) fn default_endpoint_changed(&self) -> Result<bool, String> {
        let Some(enumerator) = &self.enumerator else {
            return Ok(false);
        };
        let current = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole) }
            .map_err(|e| format!("默认播放端点不可用：{e}"))?;
        Ok(endpoint_id_from_device(&current)? != self.endpoint.id)
    }
}

impl Drop for PlaybackLoopback {
    fn drop(&mut self) {
        let _ = unsafe { self.client.Stop() };
    }
}

struct MixFormat(*mut WAVEFORMATEX);

/// 端点打开、事件等待、重连和采样转换由回采线程执行。
pub(crate) struct SystemReference {
    state: Arc<Mutex<SystemReferenceBuffer>>,
    running: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

pub(crate) struct SystemReferenceRead {
    pub generation: Option<u64>, // generation（读取时确认的参考代次）。
    pub samples: Result<[i16; FRAME_SAMPLES], ReferenceUnavailable>, // samples（完整窗口或未提供参考的原因）。
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ReferenceUnavailable {
    LockContended,           // LockContended（回采共享锁正被占用）。
    NotArrived,              // NotArrived（请求的采样尚未到达）。
    Expired,                 // Expired（请求窗口早于所保留的采样）。
    Discontinuous,           // Discontinuous（请求窗口跨过采样断点）。
    DeviceChanged,           // DeviceChanged（播放端点切换导致窗口失效或暂不可用）。
    CaptureFailed(Arc<str>), // CaptureFailed（系统回采失败及具体错误）。
    InvalidTimestamp,        // InvalidTimestamp（设备时钟无法定位请求窗口）。
}

const REFERENCE_HISTORY_FRAMES: usize = 26; // REFERENCE_HISTORY_FRAMES（回采历史最多保留的 20 毫秒帧数）。

struct SystemReferenceBuffer {
    frames: VecDeque<Arc<CaptureFrame>>,
    generation: u64,
    retirement: Arc<OnceLock<ReferenceUnavailable>>, // retirement（已取出的窗口可在锁外检查该代是否被撤销）。
    boundary: Option<ReferenceUnavailable>, // boundary（回采历史开头的断点或播放端点切换原因）。
}

impl Default for SystemReferenceBuffer {
    fn default() -> Self {
        Self {
            frames: VecDeque::with_capacity(REFERENCE_HISTORY_FRAMES),
            generation: 0,
            retirement: Arc::new(OnceLock::new()),
            boundary: None,
        }
    }
}

struct ReferenceWindow {
    first: Arc<CaptureFrame>,
    offset: usize,
    following: Option<Arc<CaptureFrame>>,
    retirement: Arc<OnceLock<ReferenceUnavailable>>,
}

impl ReferenceWindow {
    fn into_samples(self) -> Result<[i16; FRAME_SAMPLES], ReferenceUnavailable> {
        let mut samples = [0; FRAME_SAMPLES];
        let (first, second) = samples.split_at_mut(FRAME_SAMPLES - self.offset);
        first.copy_from_slice(&self.first.pcm[self.offset..]);
        if let Some(following) = &self.following {
            second.copy_from_slice(&following.pcm[..self.offset]);
        }
        match self.retirement.get() {
            Some(reason) => Err(reason.clone()),
            None => Ok(samples),
        }
    }
}

impl SystemReferenceBuffer {
    fn push(&mut self, frame: Arc<CaptureFrame>) -> Option<Arc<CaptureFrame>> {
        if frame.pcm.len() != FRAME_SAMPLES {
            self.retire(ReferenceUnavailable::Discontinuous);
            return Some(frame);
        }
        if self.frames.back().is_some_and(|last| {
            frame.discontinuity_before
                || last.start_sample.checked_add(FRAME_SAMPLES as u64) != Some(frame.start_sample)
        }) || (self.boundary.is_none() && frame.discontinuity_before)
        {
            self.retire(ReferenceUnavailable::Discontinuous);
        }
        let evicted = if self.frames.len() == REFERENCE_HISTORY_FRAMES {
            self.boundary = None;
            self.frames.pop_front()
        } else {
            None
        };
        if matches!(self.boundary, Some(ReferenceUnavailable::CaptureFailed(_))) {
            self.boundary = None;
        }
        self.frames.push_back(frame);
        evicted
    }

    fn window(&self, at_us: u64) -> Result<ReferenceWindow, ReferenceUnavailable> {
        let (Some(oldest), Some(anchor)) = (self.frames.front(), self.frames.back()) else {
            return Err(self
                .boundary
                .clone()
                .unwrap_or(ReferenceUnavailable::NotArrived));
        };
        if at_us == 0 || anchor.device_time_us == 0 {
            return Err(ReferenceUnavailable::InvalidTimestamp);
        }
        // 只用最新设备时钟作一次映射，相邻帧按连续采样编号索引。
        let delta =
            (i128::from(at_us) - i128::from(anchor.device_time_us)) * i128::from(TARGET_RATE);
        let from_oldest = i128::from(anchor.start_sample) - i128::from(oldest.start_sample)
            + (delta + delta.signum() * 500_000) / 1_000_000;
        if from_oldest < 0 {
            return Err(self
                .boundary
                .clone()
                .unwrap_or(ReferenceUnavailable::Expired));
        }
        if from_oldest + FRAME_SAMPLES as i128 > (self.frames.len() * FRAME_SAMPLES) as i128 {
            return Err(ReferenceUnavailable::NotArrived);
        }
        let from_oldest = from_oldest as usize;
        let frame_index = from_oldest / FRAME_SAMPLES;
        let offset = from_oldest % FRAME_SAMPLES;
        Ok(ReferenceWindow {
            first: Arc::clone(&self.frames[frame_index]),
            offset,
            following: (offset > 0).then(|| Arc::clone(&self.frames[frame_index + 1])),
            retirement: Arc::clone(&self.retirement),
        })
    }

    fn retire(&mut self, reason: ReferenceUnavailable) {
        let _ = self.retirement.set(reason.clone());
        self.frames.clear();
        self.generation += 1;
        self.retirement = Arc::new(OnceLock::new());
        self.boundary = Some(reason);
    }
}

impl SystemReference {
    pub(crate) fn start() -> Result<Self, String> {
        let state = Arc::new(Mutex::new(SystemReferenceBuffer::default()));
        let running = Arc::new(AtomicBool::new(true));
        let (shared, active) = (state.clone(), running.clone());
        let thread = thread::Builder::new()
            .name("system-aec-reference".into())
            .spawn(move || {
                while active.load(Ordering::Acquire) {
                    match PlaybackLoopback::open_system() {
                        Ok(mut stream) => {
                            let retire = match Self::capture(&mut stream, &shared, &active) {
                                Ok(true) => ReferenceUnavailable::DeviceChanged,
                                Ok(false) => break,
                                Err(error) => ReferenceUnavailable::CaptureFailed(error.into()),
                            };
                            // 在可能缓慢的驱动停止前撤销上一代参考。
                            if let Ok(mut state) = shared.lock() {
                                state.retire(retire);
                            }
                        }
                        Err(error) => {
                            if let Ok(mut state) = shared.lock() {
                                state.retire(ReferenceUnavailable::CaptureFailed(error.into()));
                            }
                        }
                    }
                    if active.load(Ordering::Acquire) {
                        thread::park_timeout(Duration::from_millis(500));
                    }
                }
            })
            .map_err(|error| format!("无法启动系统回声参考：{error}"))?;
        Ok(Self {
            state,
            running,
            thread: Some(thread),
        })
    }

    fn capture(
        stream: &mut PlaybackLoopback,
        shared: &Mutex<SystemReferenceBuffer>,
        active: &AtomicBool,
    ) -> Result<bool, String> {
        let mut next_endpoint_check = Instant::now() + Duration::from_millis(500);
        while active.load(Ordering::Acquire) {
            if Instant::now() >= next_endpoint_check {
                next_endpoint_check = Instant::now() + Duration::from_millis(500);
                if stream.default_endpoint_changed()? {
                    return Ok(true);
                }
            }
            stream.poll(|frame| {
                let frame = Arc::new(frame);
                let evicted = shared.lock().map(|mut state| state.push(frame));
                drop(evicted); // 在释放共享锁后回收被淘汰的帧。
                Ok(())
            })?;
        }
        Ok(false)
    }

    pub(crate) fn read(&self, at_us: u64) -> SystemReferenceRead {
        let (generation, window) = match self.state.try_lock() {
            Ok(state) => (Some(state.generation), state.window(at_us)),
            Err(TryLockError::WouldBlock) => (None, Err(ReferenceUnavailable::LockContended)),
            Err(TryLockError::Poisoned(_)) => (
                None,
                Err(ReferenceUnavailable::CaptureFailed(Arc::from(
                    "系统回采共享状态不可用",
                ))),
            ),
        };
        // 采样复制和撤销检查都在锁外执行。
        SystemReferenceRead {
            generation,
            samples: window.and_then(ReferenceWindow::into_samples),
        }
    }
}

impl Drop for SystemReference {
    fn drop(&mut self) {
        self.running.store(false, std::sync::atomic::Ordering::Release);
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            // Its owner releases COM on return. A slow endpoint activation or
            // driver teardown must not hold capture_stop or the next capture.
            drop(thread);
        }
    }
}

impl MixFormat {
    fn new(pointer: *mut WAVEFORMATEX) -> Result<Self, String> {
        if pointer.is_null() {
            Err("默认播放端点返回空格式".into())
        } else {
            Ok(Self(pointer))
        }
    }
}

impl Drop for MixFormat {
    fn drop(&mut self) {
        unsafe { CoTaskMemFree(Some(self.0.cast::<c_void>())) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reference_frame(start_sample: u64, at_us: u64, value: i16, gap: bool) -> Arc<CaptureFrame> {
        Arc::new(CaptureFrame {
            sequence: start_sample / 320,
            start_sample,
            device_time_us: at_us,
            discontinuity_before: gap,
            pcm: vec![value; 320],
        })
    }

    fn reference_with_state(state: Arc<Mutex<SystemReferenceBuffer>>) -> SystemReference {
        SystemReference {
            state,
            running: Arc::new(AtomicBool::new(true)),
            thread: None,
        }
    }

    fn read(
        buffer: &SystemReferenceBuffer,
        at_us: u64,
    ) -> Result<[i16; FRAME_SAMPLES], ReferenceUnavailable> {
        buffer.window(at_us).and_then(ReferenceWindow::into_samples)
    }

    #[test]
    fn system_reference_reads_only_complete_timestamped_windows() {
        let mut buffer = SystemReferenceBuffer::default();
        buffer.push(reference_frame(0, 1_000_000, 100, false));
        assert_eq!(
            read(&buffer, 1_010_000),
            Err(ReferenceUnavailable::NotArrived)
        );
        buffer.push(reference_frame(320, 1_020_000, 200, false));
        let samples = read(&buffer, 1_010_000).unwrap();
        assert!(samples[..160].iter().all(|value| *value == 100));
        assert!(samples[160..].iter().all(|value| *value == 200));
        assert_eq!(read(&buffer, 990_000), Err(ReferenceUnavailable::Expired));
        assert_eq!(
            read(&buffer, 1_040_000),
            Err(ReferenceUnavailable::NotArrived)
        );
        assert_eq!(read(&buffer, 1_020_000), Ok([200; 320]));
    }

    #[test]
    fn system_reference_gap_retires_the_old_output_generation() {
        let mut buffer = SystemReferenceBuffer::default();
        buffer.push(reference_frame(0, 1_000_000, 100, false));
        buffer.push(reference_frame(640, 1_040_000, 200, false));
        assert_eq!(
            read(&buffer, 1_010_000),
            Err(ReferenceUnavailable::Discontinuous)
        );
        assert_eq!(buffer.generation, 1);
        buffer.push(reference_frame(0, 2_000_000, 300, true));
        assert_eq!(buffer.generation, 2);
        assert_eq!(
            read(&buffer, 1_000_000),
            Err(ReferenceUnavailable::Discontinuous)
        );
        assert_eq!(read(&buffer, 2_000_000), Ok([300; 320]));
    }

    #[test]
    fn system_reference_packet_qpc_jitter_does_not_make_sample_holes() {
        let mut buffer = SystemReferenceBuffer::default();
        for i in 0..60_u64 {
            let jitter = [0, 150, 50, 200][i as usize % 4];
            buffer.push(reference_frame(
                i * 320,
                1_000_000 + i * 20_000 + jitter,
                100,
                false,
            ));
            if i > 1 {
                assert_eq!(
                    read(&buffer, 1_000_000 + i * 20_000 - 10_000),
                    Ok([100; 320])
                );
            }
        }
        assert_eq!(buffer.generation, 0);
        assert_eq!(
            read(&buffer, 0),
            Err(ReferenceUnavailable::InvalidTimestamp)
        );
    }

    #[test]
    fn system_reference_failure_retires_audio_and_is_in_the_frame_snapshot() {
        let state = Arc::new(Mutex::new(SystemReferenceBuffer::default()));
        state
            .lock()
            .unwrap()
            .push(reference_frame(0, 1_000_000, 100, false));
        let reason = ReferenceUnavailable::CaptureFailed("输出端点不可用".into());
        state.lock().unwrap().retire(reason.clone());
        let reference = reference_with_state(Arc::clone(&state));
        let read = reference.read(1_000_000);
        assert_eq!(read.generation, Some(1));
        assert_eq!(read.samples, Err(reason));
        state
            .lock()
            .unwrap()
            .push(reference_frame(0, 1_100_000, 200, false));
        assert_eq!(reference.read(1_100_000).samples, Ok([200; 320]));
        assert_eq!(
            reference.read(1_000_000).samples,
            Err(ReferenceUnavailable::Expired)
        );
    }

    #[test]
    fn system_reference_never_waits_for_occupied_state_or_unpublished_audio() {
        let state = Arc::new(Mutex::new(SystemReferenceBuffer::default()));
        let reference = reference_with_state(Arc::clone(&state));
        assert_eq!(
            reference.read(1_000_000).samples,
            Err(ReferenceUnavailable::NotArrived)
        );
        let guard = state.lock().unwrap();
        let (result, completed) = mpsc::channel();
        let reader = thread::spawn(move || result.send(reference.read(1_000_000)).unwrap());
        let result = completed.recv_timeout(Duration::from_millis(250));
        drop(guard);
        reader.join().unwrap();
        let result = result.expect("麦克风读取等待了占用的回采共享锁");
        assert_eq!(result.generation, None);
        assert_eq!(result.samples, Err(ReferenceUnavailable::LockContended));
    }

    #[test]
    fn system_reference_rejects_a_window_retracted_after_the_lock_is_released() {
        let state = Mutex::new(SystemReferenceBuffer::default());
        state
            .lock()
            .unwrap()
            .push(reference_frame(0, 1_000_000, 100, false));
        let window = state.lock().unwrap().window(1_000_000).unwrap();
        state
            .lock()
            .unwrap()
            .retire(ReferenceUnavailable::DeviceChanged);
        assert_eq!(
            window.into_samples(),
            Err(ReferenceUnavailable::DeviceChanged)
        );
        assert_eq!(
            read(&state.lock().unwrap(), 1_000_000),
            Err(ReferenceUnavailable::DeviceChanged)
        );
        state
            .lock()
            .unwrap()
            .push(reference_frame(0, 1_100_000, 200, true));
        assert_eq!(state.lock().unwrap().generation, 1);
        assert_eq!(
            read(&state.lock().unwrap(), 1_090_000),
            Err(ReferenceUnavailable::DeviceChanged)
        );
        assert_eq!(read(&state.lock().unwrap(), 1_100_000), Ok([200; 320]));
    }

    #[test]
    fn system_reference_does_not_read_evicted_history_or_treat_a_partial_frame_as_silence() {
        let mut buffer = SystemReferenceBuffer::default();
        for index in 0..=REFERENCE_HISTORY_FRAMES as u64 {
            buffer.push(reference_frame(
                index * 320,
                1_000_000 + index * 20_000,
                100,
                false,
            ));
        }
        assert_eq!(read(&buffer, 1_010_000), Err(ReferenceUnavailable::Expired));
        assert_eq!(read(&buffer, 1_020_000), Ok([100; 320]));
        let mut partial = reference_frame(27 * 320, 1_540_000, 0, false);
        Arc::get_mut(&mut partial).unwrap().pcm.truncate(319);
        buffer.push(partial);
        assert_eq!(
            read(&buffer, 1_530_000),
            Err(ReferenceUnavailable::Discontinuous)
        );
    }

    #[test]
    fn system_reference_stop_does_not_wait_for_a_blocked_endpoint_owner() {
        let (release, blocked) = mpsc::channel();
        let (finished, done) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            let _ = blocked.recv();
            let _ = finished.send(());
        });
        let reference = SystemReference {
            state: Arc::new(std::sync::Mutex::new(SystemReferenceBuffer::default())),
            running: Arc::new(std::sync::atomic::AtomicBool::new(true)), thread: Some(thread),
        };
        let (dropped, released) = mpsc::channel();
        let dropper = std::thread::spawn(move || { drop(reference); let _ = dropped.send(()); });
        let result = released.recv_timeout(Duration::from_millis(250));
        let _ = release.send(());
        assert!(done.recv_timeout(Duration::from_secs(2)).is_ok());
        dropper.join().unwrap();
        assert!(result.is_ok(), "capture stop waited for the endpoint driver");
    }

    #[test]
    fn process_loopback_counts_samples_and_detects_gaps_with_zero_device_position() {
        let mut timeline = ProcessTimeline::default();
        let mut packet = |time| {
            timeline.normalize(
                CapturePacketTiming {
                    position: 0,
                    device_time_us: time,
                    discontinuity: false,
                },
                441,
            )
        };
        let first = packet(20_000);
        let second = packet(30_000);
        let unstamped = packet(0);
        let after_gap = packet(80_000);
        assert_eq!(
            (
                first.position,
                second.position,
                unstamped.position,
                after_gap.position
            ),
            (0, 441, 882, 1_323)
        );
        assert_eq!(unstamped.device_time_us, 40_000);
        assert!(!first.discontinuity && !second.discontinuity && !unstamped.discontinuity);
        assert!(after_gap.discontinuity);
    }
}
