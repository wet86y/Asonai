//! 观察队列与批次事务：筛帧不受冻结、确认和消费频率影响。
use super::{detector::{Detector, Selected}, image, local::LocalDetector, Detection, Frame, WorkerPacket};
use super::watch::{Tracks, WatchRegion, WatchView};
use serde_json::{json, Value};
use crate::native_screen::OriginalFrame;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use uuid::Uuid;

struct Row {
    snapshot_id: Option<String>, // snapshot_id（主动查证请求标识）。
    original_size: Option<[usize;2]>,
    watch: Option<WatchView>, // watch（独立裁片的身份及尺寸，主画面为空）。
    sequence: u64,   // sequence（已确认帧递增序号）。
    segment: String, // segment（采集段标识）。
    metadata: Value, // metadata（帧时间、采集范围和确认原因）。
    png: Arc<[u8]>,  // png（原始帧的压缩图片，共享所有权）。
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_watch_regions_use_same_original_frame_and_snapshot_keeps_time() {
        let mut core = ObservationCore::new("watch", 64, 36, 64 * 1024 * 1024).unwrap();
        let regions = [
            WatchRegion { request: json!({"name":"subtitle"}), bounds: [4,8,20,20] },
            WatchRegion { request: json!({"name":"hud"}), bounds: [100,20,116,32] },
        ];
        core.watch_regions(&regions,128,72,false).unwrap();
        let send = |core: &mut ObservationCore, n: u64, red: u8, green: u8| {
            let mut raw = vec![0;128*72*3];
            for y in 8..20 { for x in 4..20 { raw[(y*128+x)*3] = red; } }
            for y in 20..32 { for x in 100..116 { raw[(y*128+x)*3+1] = green; } }
            let original = OriginalFrame { rgb: raw.into(),width:128,height:72 };
            core.push_source(Frame { rgb: vec![17;64*36*3],t:n as f64*0.1,
                captured_at:100.+n as f64*0.1,device_time_us:1_000_000+n*100_000,
                monitor_bounds:json!([10,20,138,92]) },Some(&original)).unwrap();
        };
        send(&mut core,0,100,100);
        send(&mut core,1,180,180);
        let initial = core.freeze("first",None).unwrap();
        let locals: Vec<_> = initial.assets.iter().filter(|a| a.metadata.get("watch_region").is_some()).collect();
        assert_eq!(locals.len(),4);
        for asset in locals.iter().filter(|a|a.metadata["frames"][0]["device_time_us"] == 1_100_000) {
            let rgb = image::decode(&asset.data,16,12).unwrap();
            if asset.metadata["watch_region"]["name"]=="subtitle" {
                assert_eq!(&rgb[..3], &[180,0,0]);
            } else { assert_eq!(&rgb[..3], &[0,180,0]); }
            assert_eq!(asset.metadata["coverage_window"]["device_from_us"],asset.metadata["coverage_window"]["device_to_us"]);
        }
        core.acknowledge("first");
        core.watch_regions(&[regions[1].clone()],128,72,false).unwrap();
        send(&mut core,2,180,180);
        assert!(core.freeze("unchanged",None).unwrap().assets.is_empty());
        core.acknowledge("unchanged");

        core.snapshot(Frame { rgb: vec![99;128*72*3],t:0.2,captured_at:100.2,device_time_us:1_200_000,
            monitor_bounds:json!([10,20,138,92]) },128,72,Value::Null,"active".into()).unwrap();
        let asset = &core.freeze("snap",None).unwrap().assets[0];
        assert_eq!(asset.metadata["snapshot_id"],"active");
        assert_eq!(asset.metadata["width"],128);
        assert_eq!(asset.metadata["frames"][0]["device_time_us"],1_200_000);
        assert_eq!(asset.metadata["coverage_window"]["device_from_us"],asset.metadata["coverage_window"]["device_to_us"]);
        assert!(asset.metadata.get("watch_region").is_none());
    }

    #[test]
    fn explicit_regions_group_original_cells_keep_order_and_dynamic_scope() {
        let mut core=ObservationCore::new("explicit",64,36,64*1024*1024).unwrap();
        let make=|name,x,algorithm|WatchRegion::map(&json!({"name":name,"algorithm":algorithm,"x":x,"y":0,"width":32,"height":16,"reference_width":64,"reference_height":16}),64,16).unwrap();
        let regions=[make("subtitle",0,"adaptive"),make("game",32,"scene")];
        core.watch_regions(&regions,64,16,true).unwrap();
        let send=|core:&mut ObservationCore,n:u64| {
            let mut raw=vec![0;64*16*3];
            for y in 0..16 { for x in 0..64 {
                let i=(y*64+x)*3;
                raw[i..i+3].copy_from_slice(if x<32 { if n%2==0 { &[220,0,0] } else { &[0,0,220] } } else if n%2==0 { &[0,20,0] } else { &[220,220,220] });
            }}
            let original=OriginalFrame { rgb:raw.into(),width:64,height:16 };
            core.push_source(Frame { rgb:Vec::new(),t:n as f64,captured_at:100.+n as f64,device_time_us:1_000_000+n*1_000_000,monitor_bounds:json!([10,20,74,36]) },Some(&original)).unwrap();
        };
        for n in 0..8 { send(&mut core,n); }
        core.flush_pending().unwrap();
        let assets=&core.freeze("push-1",None).unwrap().assets;
        let mut sequence=0;
        let mut subtitle=0;
        let mut game=0;
        for asset in assets {
            let name=asset.metadata["watch_region"]["name"].as_str().unwrap();
            let frames=asset.metadata["frames"].as_array().unwrap();
            let (w,h)=(asset.metadata["width"].as_u64().unwrap() as usize,asset.metadata["height"].as_u64().unwrap() as usize);
            let rgb=image::decode(&asset.data,w,h).unwrap();
            for frame in frames {
                sequence+=1;
                assert_eq!(frame["sequence"],sequence);
                assert_eq!(frame["watch_region"]["name"],name);
                assert_eq!(frame["cell"]["width"],32);
                assert_eq!(frame["cell"]["height"],16);
                assert!(frame["capture_sequence"].is_u64());
                if name=="subtitle" {
                    subtitle+=1;
                    let x=frame["cell"]["x"].as_u64().unwrap() as usize;
                    let y=frame["cell"]["y"].as_u64().unwrap() as usize;
                    let n=(frame["device_time_us"].as_u64().unwrap()-1_000_000)/1_000_000;
                    assert_eq!(&rgb[(y*w+x)*3..(y*w+x)*3+3],if n%2==0 { &[220,0,0] } else { &[0,0,220] });
                } else { game+=1; }
            }
        }
        assert_eq!(subtitle,8);
        assert!(game>0);
        assert!(assets.iter().any(|asset|asset.metadata["watch_region"]["name"]=="subtitle" && asset.metadata["frames"].as_array().unwrap().len()==8));
        if let Some(directory)=std::env::var_os("VOXLOCK_OBSERVATION_SAMPLE_DIR") {
            let directory=std::path::PathBuf::from(directory);
            std::fs::create_dir_all(&directory).unwrap();
            let asset=assets.iter().find(|asset|asset.metadata["watch_region"]["name"]=="subtitle" && asset.metadata["frames"].as_array().unwrap().len()==8).unwrap();
            std::fs::write(directory.join("explicit-adaptive-collage.png"),&asset.data).unwrap();
            std::fs::write(directory.join("explicit-adaptive-collage.json"),serde_json::to_vec_pretty(&asset.metadata).unwrap()).unwrap();
        }

        assert!(core.acknowledge("push-1"));
        assert_eq!(core.status()["bytes"],0);
        assert!(core.freeze("push-1",None).is_err());
        let replacement=make("game",16,"adaptive");
        core.watch_regions(&[regions[0].clone(),replacement],64,16,true).unwrap();
        send(&mut core,9);
        let next=&core.freeze("push-2",None).unwrap().assets;
        assert_eq!(next.len(),1);
        assert_eq!(next[0].metadata["watch_region"]["name"],"game");
    }

    #[test]
    fn switching_to_explicit_regions_does_not_confirm_old_implicit_candidate() {
        let mut core=ObservationCore::new("change-mode",64,36,64*1024*1024).unwrap();
        core.push(Frame {rgb:vec![60;64*36*3],t:0.,captured_at:100.,device_time_us:1_000_000,monitor_bounds:Value::Null}).unwrap();
        assert!(core.drain_ready().is_empty());
        let region=WatchRegion::map(&json!({"name":"subtitle","algorithm":"adaptive","x":10,"y":20,"width":20,"height":10,"reference_width":64,"reference_height":36}),64,36).unwrap();
        core.watch_regions(&[region],64,36,true).unwrap();
        assert!(core.freeze("empty",None).unwrap().assets.is_empty());
        let original=OriginalFrame {rgb:vec![120;64*36*3].into(),width:64,height:36};
        core.push_source(Frame {rgb:Vec::new(),t:1.,captured_at:101.,device_time_us:2_000_000,monitor_bounds:json!([0,0,64,36])},Some(&original)).unwrap();
        let assets=&core.freeze("scoped",None).unwrap().assets;
        assert_eq!(assets.len(),1);
        assert_eq!(assets[0].metadata["watch_region"]["name"],"subtitle");
        assert_eq!(assets[0].metadata["width"],20);
        assert_eq!(assets[0].metadata["height"],10);
    }

    #[test]
    fn high_entropy_explicit_collage_splits_without_resizing_cells() {
        let mut core=ObservationCore::new("high-entropy-explicit",64,36,64*1024*1024).unwrap();
        let region=WatchRegion::map(&json!({"name":"large","algorithm":"adaptive"}),1280,720).unwrap();
        let mut seed=0x4a71_29d3u32;
        for n in 0..2u64 {
            let rgb=(0..1280*720*3).map(|_| {seed^=seed<<13;seed^=seed>>17;seed^=seed<<5;seed as u8}).collect();
            let view=WatchView {info:region.info([1280,720],1,"local"),width:1280,height:720};
            core.retain_frame(Frame {rgb,t:n as f64,captured_at:100.+n as f64,device_time_us:1+n*1_000_000,monitor_bounds:json!([0,0,1280,720])},"watch",Some(view),None).unwrap();
        }
        let assets=&core.freeze("split",None).unwrap().assets;
        assert_eq!(assets.len(),2);
        for asset in assets {
            assert!(asset.data.len()<=4*1024*1024);
            assert_eq!(asset.metadata["width"],1280);
            assert_eq!(asset.metadata["height"],720);
            assert_eq!(asset.metadata["frames"].as_array().unwrap().len(),1);
            assert_eq!(asset.metadata["frames"][0]["cell"],json!({"x":0,"y":0,"width":1280,"height":720}));
        }
    }

    #[test]
    #[ignore = "复用显式指定的离线合成字幕字形夹具"]
    fn explicit_region_replay_prior_synthetic_glyphs() {
        let path=std::env::var_os("VOXLOCK_OBSERVATION_GLYPHS").expect("缺少合成字幕夹具路径");
        let glyphs=std::fs::read(path).unwrap();
        assert_eq!(glyphs.len(),12*720*64*4);
        let (width,height)=(2560,1380);
        let requested=json!({"name":"subtitle","algorithm":"adaptive","x":459,"y":1061,"width":1138,"height":152,"reference_width":width,"reference_height":height});
        let region=WatchRegion::map(&requested,width,height).unwrap();
        assert_eq!(region.bounds,[459,1061,1597,1213]);
        assert_eq!(region.size(),(1138,152));
        let palette=[[24,86,138],[155,44,22],[32,114,64],[109,36,128]];
        for dynamic in [false,true] {
            let mut core=ObservationCore::new("prior-glyphs",64,36,64*1024*1024).unwrap();
            core.watch_regions(&[region.clone()],width,height,true).unwrap();
            let mut raw=OriginalFrame {rgb:vec![36;width*height*3].into(),width,height};
            let mut hits=[0;12];
            for n in 0..288usize {
                let rgb=Arc::get_mut(&mut raw.rgb).unwrap();
                for y in 0..152 { for x in 0..1138 {
                    let pixel=((1061+y)*width+459+x)*3;
                    if dynamic { rgb[pixel..pixel+3].copy_from_slice(&palette[((x+n*5)/130+(y+n*2)/118)%4]); }
                    else { rgb[pixel..pixel+3].fill(36); }
                }}
                for y in 0..64 { for x in 0..720 {
                    let alpha=glyphs[((n/24*64+y)*720+x)*4].saturating_sub(36) as u16;
                    let pixel=((1061+44+y)*width+459+209+x)*3;
                    for channel in &mut rgb[pixel..pixel+3] { *channel=(*channel as u16+((255-*channel as u16)*alpha+109)/219) as u8; }
                }}
                let t=n as f64/12.;
                core.push_source(Frame {rgb:Vec::new(),t,captured_at:100.+t,device_time_us:1+(n as u64*1_000_000/12),monitor_bounds:json!([0,0,width,height])},Some(&raw)).unwrap();
                if n%5==4 || n==287 {
                    let request=format!("push-{}",n/5+1);
                    let batch=core.freeze(&request,None).unwrap();
                    for asset in &batch.assets { for frame in asset.metadata["frames"].as_array().unwrap() {
                        let stage=((frame["device_time_us"].as_u64().unwrap()-1)*12/1_000_000+1)/24;
                        hits[stage.min(11) as usize]+=1;
                        assert_eq!(frame["cell"]["width"],1138);
                        assert_eq!(frame["cell"]["height"],152);
                        assert_eq!(frame["watch_region"]["source_bounds"],json!([459,1061,1597,1213]));
                    }}
                    assert!(core.acknowledge(&request));
                }
            }
            println!("原选区1138×152，动态背景={}，12段留帧数={:?}，总帧数={}",dynamic,hits,hits.iter().sum::<usize>());
            assert!(hits.iter().all(|n|*n>0));
            assert!(hits.iter().sum::<usize>()<=20,"动态背景造成持续误触");
        }
    }

    #[test]
    #[ignore = "模拟时钟长时持续运行验收"]
    fn explicit_regions_simulated_clock_long_run() {
        use std::time::Instant;
        for (seconds,mixed) in [(1800usize,false),(7200,true)] {
            let mut core=ObservationCore::new("simulated-clock",64,36,64*1024*1024).unwrap();
            let (width,height)=(160,96);
            let subtitle=WatchRegion::map(&json!({"name":"subtitle","algorithm":"adaptive","x":0,"y":64,"width":160,"height":32,"reference_width":width,"reference_height":height}),width,height).unwrap();
            let mut regions=vec![subtitle];
            if mixed { regions.push(WatchRegion::map(&json!({"name":"game","algorithm":"scene","x":0,"y":0,"width":160,"height":64,"reference_width":width,"reference_height":height}),width,height).unwrap()); }
            core.watch_regions(&regions,width,height,true).unwrap();
            let start=Instant::now();
            let mut durations=Vec::new();
            let mut total_durations=Vec::new();
            let mut ready=0usize;
            let mut emitted=0usize;
            let mut subtitle_frames=0usize;
            let mut maximum=0usize;
            let mut serial=0;
            for n in 0..seconds*12 {
                let t=n as f64/12.;
                let mut rgb=vec![16;width*height*3];
                let color=if n/36%2==0 { [250,10,20] } else { [20,10,250] };
                for y in 68..84 { for x in 8..152 {
                    if (x/4)%2==0 { rgb[(y*width+x)*3..(y*width+x)*3+3].copy_from_slice(&color); }
                }}
                if mixed { for y in 0..64 { for x in 0..160 {
                    let v=((x+y+n/12)%128*2) as u8;
                    rgb[(y*width+x)*3..(y*width+x)*3+3].fill(v);
                }}}
                let raw=OriginalFrame {rgb:rgb.into(),width,height};
                let now=Instant::now();
                core.push_source(Frame {rgb:Vec::new(),t,captured_at:100.+t,device_time_us:1+(n as u64*1_000_000/12),monitor_bounds:json!([0,0,width,height])},Some(&raw)).unwrap();
                ready+=core.drain_ready().len();
                durations.push(now.elapsed().as_micros());
                maximum=maximum.max(core.bytes);
                if n%5==4 || n+1==seconds*12 {
                    if n+1==seconds*12 { core.flush_pending().unwrap();ready+=core.drain_ready().len(); }
                    serial+=1;
                    let request=format!("push-{serial}");
                    let batch=core.freeze(&request,None).unwrap();
                    for asset in &batch.assets {
                        assert!(asset.metadata["width"].as_u64().unwrap()<=4096);
                        assert!(asset.metadata["height"].as_u64().unwrap()<=4096);
                        assert!(asset.data.len()<=4*1024*1024);
                        let count=asset.metadata["frames"].as_array().unwrap().len();
                        emitted+=count;
                        if asset.metadata["watch_region"]["name"]=="subtitle" { subtitle_frames+=count; }
                    }
                    assert!(core.acknowledge(&request));
                    assert_eq!(core.bytes,0);
                    assert_eq!(core.settled.len(),0);
                }
                total_durations.push(now.elapsed().as_micros());
            }
            assert_eq!(ready,emitted);
            assert_eq!(subtitle_frames,seconds/3);
            assert!(emitted>=subtitle_frames);
            let quarter=durations.len()/4;
            let mut first=durations[..quarter].to_vec();first.sort_unstable();
            let mut last=durations[durations.len()-quarter..].to_vec();last.sort_unstable();
            let mut first_total=total_durations[..quarter].to_vec();first_total.sort_unstable();
            let mut last_total=total_durations[total_durations.len()-quarter..].to_vec();last_total.sort_unstable();
            println!("含封图及确认耗时首尾中位微秒={}/{} 首尾95百分位微秒={}/{}",first_total[quarter/2],last_total[quarter/2],first_total[quarter*95/100],last_total[quarter*95/100]);
            println!("模拟秒数={} 混合={} 输入帧={} 输出帧={} 字幕={} 峰值缓存字节={} 首尾中位微秒={}/{} 首尾95百分位微秒={}/{} 实际耗时秒={:.2}",seconds,mixed,durations.len(),emitted,subtitle_frames,maximum,first[quarter/2],last[quarter/2],first[quarter*95/100],last[quarter*95/100],start.elapsed().as_secs_f64());
        }
    }

    #[test]
    fn image_identity_and_coverage_do_not_depend_on_audio_or_delivery_retry() {
        let mut core = ObservationCore::new("independent", 64, 36, 64 * 1024 * 1024).unwrap();
        for n in 0..2 {
            core.push(Frame {
                rgb: vec![91; 64 * 36 * 3],
                t: 1. + n as f64 * 0.1,
                captured_at: 100. + n as f64 * 0.1,
                device_time_us: 1_000_000 + n * 100_000,
                monitor_bounds: json!(null),
            })
            .unwrap();
        }
        let asset = &core.freeze("same", None).unwrap().assets[0];
        assert_eq!(asset.metadata["height"], 36);
        assert!(asset.metadata.get("audio_strip").is_none());
        assert!(asset.metadata["coverage_window"]["device_from_us"].is_u64());
        let original = asset.data.clone();
        let identity = asset.metadata.clone();
        assert!(image::decode(&original, 64, 36)
            .unwrap()
            .iter()
            .all(|byte| *byte == 91));
        let retry = &core.freeze("same", None).unwrap().assets[0];
        assert_eq!(retry.data, original);
        assert_eq!(retry.metadata, identity);
        assert!(core.acknowledge("same"));
        assert_eq!(core.status()["bytes"], 0);
    }
    #[test]
    fn idle_flush_confirms_single_candidate_once_with_original_time_and_coverage() {
        let mut core = ObservationCore::new("idle", 64, 36, 64 * 1024 * 1024).unwrap();
        core.push(Frame {
            rgb: vec![91; 64 * 36 * 3],
            t: 1.25,
            captured_at: 1_700_000_001.25,
            device_time_us: 1_250_000,
            monitor_bounds: json!([10, 20, 74, 56]),
        }).unwrap();
        assert!(core.drain_ready().is_empty());
        assert_eq!(core.status()["sequence"], 0);

        core.flush_pending().unwrap();
        let ready = core.drain_ready();
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].header["captured_at"], 1_700_000_001.25);
        let asset = &core.freeze("first", None).unwrap().assets[0];
        assert_eq!(asset.metadata["frames"][0]["t"], 1.25);
        assert_eq!(asset.metadata["frames"][0]["device_time_us"], 1_250_000u64);
        assert_eq!(asset.metadata["frames"][0]["monitor_bounds"], json!([10, 20, 74, 56]));
        assert_eq!(asset.metadata["from"], 1_700_000_001.25);
        assert_eq!(asset.metadata["to"], 1_700_000_001.25);
        assert_eq!(asset.metadata["coverage_window"], json!({"device_from_us": 1_250_000u64,
            "device_to_us": 1_250_000u64}));
        assert!(core.acknowledge("first"));

        core.flush_pending().unwrap();
        core.flush_pending().unwrap();
        assert!(core.drain_ready().is_empty());
        assert_eq!(core.status()["sequence"], 1);
        assert!(core.freeze("again", None).unwrap().assets.is_empty());
        assert_eq!(core.status()["bytes"], 0);
    }
    #[test]
    fn failed_collage_leaves_all_originals_and_accounting_in_pending_queue() {
        let mut c = ObservationCore::new("fault", 64, 36, 64 * 1024 * 1024).unwrap();
        for segment in 0..2 {
            for n in 0..2 {
                c.push(Frame {
                    rgb: vec![30 + segment * 80; 64 * 36 * 3],
                    t: (segment * 2 + n) as f64,
                    captured_at: 1700000000. + (segment * 2 + n) as f64,
                    device_time_us: (segment * 2 + n) as u64 * 1_000_000,
                    monitor_bounds: Value::Null,
                })
                .unwrap();
            }
        }
        assert!(c.pending.len() >= 2);
        let before = c.status();
        let sequences = c.pending.iter().map(|f| f.sequence).collect::<Vec<_>>();
        c.pending[0].png = Arc::from(b"broken internal image".as_slice());
        assert!(c.freeze("encoding-failure", None).is_err());
        assert_eq!(c.status(), before);
        assert_eq!(
            c.pending.iter().map(|f| f.sequence).collect::<Vec<_>>(),
            sequences
        );
    }
}

pub struct Asset {
    pub metadata: Value, // metadata（交付图片说明）。
    pub data: Arc<[u8]>, // data（交付图片二进制数据）。
}

pub struct Frozen {
    frames: Vec<Row>,       // frames（仍可归还的确认原帧）。
    pub assets: Vec<Asset>, // assets（稳定标识的成品图片）。
    extra_bytes: usize,     // extra_bytes（拼图新分配的压缩字节）。
}

enum Selector {
    Scene(Box<Detector>),
    Local(LocalDetector),
}

pub struct ObservationCore {
    cycle: String,                      // cycle（本次观察周期）。
    segment: String,                    // segment（当前连续采集段）。
    width: usize,                       // width（画布宽度）。
    height: usize,                      // height（画布高度）。
    image_budget: usize,                // image_budget（压缩原图及冻结图片总预算）。
    detection: Detection,               // detection（跨采集段保留的检测配置）。
    explicit_regions: bool,
    detector: Option<Selector>,         // detector（与交付独立的检测状态）。
    tracks: Tracks,                     // tracks（同一原帧上的各局部检测器）。
    sequence: u64,                      // sequence（最后确认帧序号）。
    last_t: f64,                        // last_t（严格递增的相对采集时间）。
    pending: Vec<Row>,                  // pending（尚未认领的确认原帧）。
    frozen: HashMap<String, Frozen>,    // frozen（等待交付确认的批次）。
    settled_push: u64,
    settled: HashSet<String>,           // settled（已结算请求，禁止迟到重试认领新帧）。
    bytes: usize,                       // bytes（当前计费的图片字节）。
    closed: bool,                       // closed（周期已关闭）。
    pause_reason: Option<&'static str>, // pause_reason（手动或容量暂停原因）。
    ready: Vec<Value>,                  // ready（本次推帧产生的确认事件）。
    coverage_through: Option<u64>,      // coverage_through（上一代表帧的画面覆盖终点）。
}

impl ObservationCore {
    #[cfg(test)]
    pub fn new(cycle: &str, width: usize, height: usize, budget: usize) -> Result<Self, String> {
        Self::with_detection(cycle, width, height, budget, Detection::Scene)
    }

    pub fn with_detection(cycle: &str, width: usize, height: usize, budget: usize, detection: Detection) -> Result<Self, String> {
        if cycle.is_empty() || cycle.len() > 128 {
            return Err("观察周期标识无效".into());
        }
        if !(64..=4096).contains(&width) || !(36..=4096).contains(&height) {
            return Err("观察画面尺寸无效".into());
        }
        let reserve = (20 * 1024 * 1024).max(width * height * 3 * 12);
        if budget < reserve + width * height * 3 * 4 {
            return Err("观察帧缓冲预算不足".into());
        }
        let mut core = Self {
            cycle: cycle.into(),
            segment: String::new(),
            width,
            height,
            image_budget: (budget - reserve) / 2,
            detection,
            explicit_regions: false,
            detector: None,
            tracks: Tracks::default(),
            sequence: 0,
            last_t: f64::NEG_INFINITY,
            pending: Vec::new(),
            frozen: HashMap::new(),
            settled_push: 0,
            settled: HashSet::new(),
            bytes: 0,
            closed: false,
            pause_reason: None,
            ready: Vec::new(),
            coverage_through: None,
        };
        core.begin_segment()?;
        Ok(core)
    }

    pub(super) fn split_coverage(&mut self) -> Result<(), String> {
        self.ensure_open()?;
        self.segment = Uuid::new_v4().to_string();
        self.last_t = f64::NEG_INFINITY;
        self.coverage_through = None;
        Ok(())
    }

    pub fn begin_segment(&mut self) -> Result<(), String> {
        self.begin_capture_segment(false)
    }

    pub(super) fn begin_capture_segment(&mut self, idle_only: bool) -> Result<(), String> {
        self.split_coverage()?;
        if !idle_only {
            // 真实缺口以后的第一帧重新按该帧绑定的列表建基准。
            self.tracks = Tracks::default();
        } else if matches!(self.detection, Detection::Local { .. }) {
            return Ok(());
        }
        if self.explicit_regions {
            self.detector=None;
            return Ok(());
        }
        self.detector = Some(match self.detection {
            Detection::Scene => Selector::Scene(Box::new(Detector::new(self.width, self.height))),
            Detection::Local { focus } => Selector::Local(LocalDetector::new(self.width, self.height, focus)),
        });
        Ok(())
    }

    /// 显式委派生效后停止隐式主场景，不确认它尚未成为材料的候选。
    pub(super) fn suppress_implicit(&mut self) {
        if !self.explicit_regions {
            self.explicit_regions=true;
            self.detector=None;
            self.coverage_through=None;
        }
    }

    pub(super) fn watch_regions(&mut self, regions: &[WatchRegion], width: usize, height: usize, explicit: bool) -> Result<(), String> {
        if explicit != self.explicit_regions {
            // 旧隐式主场景尚未确认的候选不能在新区域委派后追加成全屏材料。
            if !explicit { self.flush_pending()?; }
            self.explicit_regions = explicit;
            self.detector = if explicit { None } else { Some(match self.detection {
                Detection::Scene => Selector::Scene(Box::new(Detector::new(self.width,self.height))),
                Detection::Local { focus } => Selector::Local(LocalDetector::new(self.width,self.height,focus)),
            }) };
            self.coverage_through = None;
        }
        let retired=self.tracks.configure(regions,width,height)?;
        self.accept_watches(retired)
    }

    pub fn push(&mut self, frame: Frame) -> Result<(), String> {
        self.push_source(frame,None)
    }

    pub fn push_source(&mut self, frame: Frame, original: Option<&OriginalFrame>) -> Result<(), String> {
        if self.closed || self.pause_reason.is_some() {
            return Ok(());
        }
        if !frame.t.is_finite()
            || frame.t <= self.last_t
            || !frame.captured_at.is_finite()
            || frame.device_time_us > 9_007_199_254_740_991
            || (!self.explicit_regions && frame.rgb.len() != self.width * self.height * 3)
        {
            return Err("采集时间或RGB（红绿蓝）帧无效".into());
        }
        self.last_t = frame.t;
        // 在主画面筛选、去重或拼图之前逐区判断，主画面不入选也不丢失局部变化。
        let changes = match original { Some(raw) => self.tracks.select(&frame, raw)?, None => Vec::new() };
        let selected = match self.detector.as_mut() {
            Some(Selector::Scene(scene)) => scene.push(frame),
            Some(Selector::Local(local)) => local.select(&frame.rgb).map(|via| Selected { frame,via }).into_iter().collect(),
            None if self.explicit_regions => Vec::new(),
            None => return Err("观察检测器已关闭".into()),
        };
        self.accept_selected(selected)?;
        self.accept_watches(changes)
    }

    /// 空闲时只确认已经采集的候选，保持区域的独立检测历史。
    pub fn flush_pending(&mut self) -> Result<(), String> {
        if self.closed || self.pause_reason.is_some() { return Ok(()); }
        let selected=match self.detector.as_mut() { Some(Selector::Scene(scene))=>scene.finish(),_=>Vec::new() };
        self.accept_selected(selected)?;
        let selected=self.tracks.finish();
        self.accept_watches(selected)
    }

    fn accept_watches(&mut self, changes: Vec<(Frame,WatchView)>) -> Result<(),String> {
        for (frame,view) in changes {
            let via=if view.info["algorithm"] == "scene" {
                match view.info["method"].as_str() { Some("cut")=>"cut",Some("mark")=>"mark",Some("floor")=>"floor",_=>"start" }
            } else { "watch" };
            self.retain_frame(frame,via,Some(view),None)?;
        }
        Ok(())
    }

    fn accept_selected(&mut self, selected: Vec<Selected>) -> Result<(), String> {
        for selected in selected {
            self.retain_frame(selected.frame, selected.via, None, None)?;
        }
        Ok(())
    }

    pub fn snapshot(&mut self, frame: Frame, width: usize, height: usize, info: Value, id: String) -> Result<(), String> {
        self.retain_frame(frame, "snapshot", Some(WatchView { info, width, height }), Some(id))
    }

    fn retain_frame(&mut self, frame: Frame, via: &str, mut watch: Option<WatchView>, snapshot_id: Option<String>) -> Result<(), String> {
        let (width, height) = watch.as_ref().map_or((self.width, self.height), |v| (v.width, v.height));
        let (png, actual_width, actual_height) = image::bounded(&frame.rgb, width, height)?;
        let original_size = if (actual_width, actual_height) != (width,height) { Some([width,height]) } else { None };
        if let Some(view) = &mut watch {
            view.width = actual_width;
            view.height = actual_height;
        }
        self.sequence = self.sequence.checked_add(1).ok_or("观察帧序号耗尽")?;
        // 局部证据只覆盖真实采样时刻。不能挤掉主画面覆盖，也不把静止局部算成长段声音。
        let mut from = frame.device_time_us;
        if watch.is_none() {
            from = self.coverage_through.unwrap_or(from);
            self.coverage_through = Some(frame.device_time_us);
        }
        let metadata = json!({"sequence":self.sequence,"segment_id":self.segment,"t":frame.t,
            "captured_at":frame.captured_at,"device_time_us":frame.device_time_us,
            "monitor_bounds":frame.monitor_bounds,"via":via,"coverage_from_us":from});
        self.bytes += png.len();
        let watch_info = watch.as_ref().map(|view| view.info.clone());
        self.pending.push(Row { sequence: self.sequence, segment: self.segment.clone(), metadata, png, watch, snapshot_id, original_size });
        self.check_capacity();
        let mut ready = json!({"event":"ready","cycle_id":self.cycle,"segment_id":self.segment,
            "sequence":self.sequence,"major":via == "cut","captured_at":frame.captured_at,"payload_bytes":0,
            "via":via, "device_time_us":frame.device_time_us});
        if let Some(info)=watch_info {
            if let Some(name)=info.get("name") { ready["watch_name"]=name.clone();ready["watch_region"]=info; }
        }
        self.ready.push(ready);
        Ok(())
    }

    pub fn freeze(&mut self, request: &str, through: Option<u64>) -> Result<&Frozen, String> {
        self.ensure_open()?;
        let through = through.unwrap_or(self.sequence);
        if request.is_empty() || request.len() > 128 || through > self.sequence {
            return Err("冻结标识或序号上界无效".into());
        }
        if self.frozen.contains_key(request) {
            return Ok(&self.frozen[request]);
        }
        if self.settled.contains(request) || request.strip_prefix("push-").and_then(|n|n.parse::<u64>().ok()).is_some_and(|n|n<=self.settled_push) {
            return Err("该请求已确认交付，不能认领新的画面".into());
        }
        let frames = self
            .pending
            .iter()
            .take_while(|r| r.sequence <= through)
            .collect::<Vec<_>>();
        let mut groups: Vec<Vec<&Row>>=Vec::new();
        for frame in &frames {
            let explicit=frame.watch.as_ref().is_some_and(|v|v.info.get("algorithm").is_some()) && frame.snapshot_id.is_none();
            let target=if explicit {
                let view=frame.watch.as_ref().unwrap();
                let maximum=if view.info["algorithm"]=="adaptive" { 8 } else { 4 };
                groups.iter_mut().rev().find(|group| {
                    let first=group[0];
                    first.snapshot_id.is_none() && first.segment==frame.segment && group.len()<maximum
                        && first.watch.as_ref().is_some_and(|other| other.width==view.width && other.height==view.height
                            && other.info["name"]==view.info["name"] && other.info["region_revision"]==view.info["region_revision"])
                        && image::native_layout(view.width,view.height,group.len()+1).is_some()
                })
            } else if frame.watch.is_none() && self.detection==Detection::Scene {
                groups.last_mut().filter(|group| group[0].watch.is_none() && group[0].segment==frame.segment && group.len()<4)
            } else { None };
            if let Some(group)=target { group.push(frame); } else { groups.push(vec![frame]); }
        }
        let renumber=groups.iter().any(|group|group[0].watch.as_ref().is_some_and(|v|v.info.get("algorithm").is_some()));
        let mut delivery_sequence=frames.first().map_or(0,|f|f.sequence-1);
        let (mut assets,mut extra_bytes)=(Vec::new(),0);
        for group in groups {
            let view=group[0].watch.as_ref();
            let native=view.is_some_and(|v|v.info.get("algorithm").is_some());
            let (cell_w,cell_h)=view.map_or((self.width,self.height),|v|(v.width,v.height));
            let mut start=0;
            while start<group.len() {
                let mut end=group.len();
                if native {
                    while end-start>1 && (image::native_layout(cell_w,cell_h,end-start).is_none() || group[start..end].iter().map(|row|row.png.len()).sum::<usize>()>4*1024*1024) { end-=1; }
                }
                let (data,columns,width,height)=loop {
                    let images=group[start..end].iter().map(|f|f.png.clone()).collect::<Vec<_>>();
                    if native {
                        let result=image::compose_native(&images,cell_w,cell_h)?;
                        if result.0.len()>4*1024*1024 && end-start>1 { end-=1;continue; }
                        break result;
                    }
                    break (image::compose(&images,cell_w,cell_h)?,1,cell_w,cell_h);
                };
                let chunk=&group[start..end];
                if chunk.len()>1 { extra_bytes+=data.len(); }
                let audio_from=chunk[0].metadata["coverage_from_us"].as_u64().unwrap();
                let audio_to=chunk[chunk.len()-1].metadata["device_time_us"].as_u64().unwrap();
                let from=chunk.iter().map(|f|f.metadata["captured_at"].as_f64().unwrap()).fold(f64::INFINITY,f64::min);
                let to=chunk.iter().map(|f|f.metadata["captured_at"].as_f64().unwrap()).fold(f64::NEG_INFINITY,f64::max);
                let metadata_frames=chunk.iter().enumerate().map(|(index,row)| {
                    let mut metadata=row.metadata.clone();
                    if renumber {
                        delivery_sequence+=1;
                        metadata["capture_sequence"]=json!(row.sequence);
                        metadata["sequence"]=json!(delivery_sequence);
                    }
                    if native {
                        metadata["watch_region"]=row.watch.as_ref().unwrap().info.clone();
                        metadata["cell"]=json!({"x":index%columns*cell_w,"y":index/columns*cell_h,"width":cell_w,"height":cell_h});
                    }
                    metadata
                }).collect::<Vec<_>>();
                let mut metadata=json!({"asset_id":Uuid::new_v4().to_string(),"cycle_id":self.cycle,
                    "segment_id":chunk[0].segment,"from":from,"to":to,"frames":metadata_frames,
                    "width":width,"height":height,"mime_type":"image/png","bytes":data.len(),"sha256":format!("{:x}",Sha256::digest(&data)),
                    "coverage_window":{"device_from_us":audio_from,"device_to_us":audio_to}});
                if let Some(view)=chunk[chunk.len()-1].watch.as_ref() { if !view.info.is_null() { metadata["watch_region"]=view.info.clone(); } }
                if let Some(id)=&chunk[0].snapshot_id { metadata["snapshot_id"]=json!(id); }
                if let Some(size)=chunk[0].original_size { metadata["original_width"]=json!(size[0]);metadata["original_height"]=json!(size[1]); }
                assets.push(Asset { metadata,data });
                start=end;
            }
        }
        // 所有图片都形成后才转移队列；编码、解码失败不能提前丢失原帧。
        let count = frames.len();
        let frames = self.pending.drain(..count).collect();
        self.bytes += extra_bytes;
        self.check_capacity();
        self.frozen.insert(
            request.into(),
            Frozen {
                frames,
                assets,
                extra_bytes,
            },
        );
        Ok(&self.frozen[request])
    }

    pub fn acknowledge(&mut self, request: &str) -> bool {
        let Some(batch) = self.frozen.remove(request) else {
            return false;
        };
        self.bytes -= batch.frames.iter().map(|f| f.png.len()).sum::<usize>() + batch.extra_bytes;
        if let Some(serial)=request.strip_prefix("push-").and_then(|n|n.parse::<u64>().ok()) { self.settled_push=self.settled_push.max(serial); } else { self.settled.insert(request.into()); }
        true
    }

    pub fn restore(&mut self, request: &str) -> bool {
        if self.closed {
            return false;
        }
        let Some(batch) = self.frozen.remove(request) else {
            return false;
        };
        self.pending.extend(batch.frames);
        self.pending.sort_unstable_by_key(|f| f.sequence);
        self.bytes -= batch.extra_bytes;
        true
    }

    pub fn pause(&mut self) {
        self.pause_reason = Some("manual");
    }

    pub fn resume(&mut self) -> Result<(), String> {
        self.ensure_open()?;
        if self.bytes >= self.image_budget {
            return Err("观察缓冲已满".into());
        }
        let capacity=self.pause_reason==Some("capacity");
        self.pause_reason = None;
        if capacity { Ok(()) } else { self.begin_segment() }
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.pending.clear();
        self.frozen.clear();
        self.settled.clear();
        self.ready.clear();
        self.bytes = 0;
        self.detector = None;
        self.tracks = Tracks::default();
    }

    pub fn status(&self) -> Value {
        json!({"cycle_id":self.cycle,"segment_id":self.segment,"sequence":self.sequence,
            "pending":self.pending.len(),"frozen":self.frozen.len(),"bytes":self.bytes,
            "pause_reason":self.pause_reason,"state":if self.closed { "closed" } else if self.pause_reason.is_some() { "paused" } else { "running" }})
    }

    pub fn drain_ready(&mut self) -> Vec<WorkerPacket> {
        self.ready
            .drain(..)
            .map(|header| WorkerPacket {
                header,
                data: Arc::from([]),
            })
            .collect()
    }

    fn ensure_open(&self) -> Result<(), String> {
        if self.closed {
            Err("观察周期已失效".into())
        } else {
            Ok(())
        }
    }
    fn check_capacity(&mut self) {
        if self.bytes >= self.image_budget {
            self.pause_reason = Some("capacity");
        }
    }
}
