//! 独立区域直接从同一原始采样裁切，每个区域有自己的检测状态及配置修订。
use super::{Frame, detector::Detector, local::LocalDetector};
use crate::{native_screen::OriginalFrame, observation_client::parse_focus};
use serde_json::{json, Value};
use voxlock_overlay_filter::{AutoFilter, MAX_PIXELS};

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct WatchRegion {
    pub request: Value,
    pub bounds: [usize; 4],
}

pub(super) struct WatchView {
    pub info: Value,
    pub width: usize,
    pub height: usize,
}

struct Track {
    region: WatchRegion,
    filter: RegionFilter,
    pixels: Vec<u8>,
    revision: u64,
    source_size: [usize;2],
    origin: f64,
}

enum RegionFilter {
    Auto(AutoFilter),
    Local(LocalDetector),
    Scene(Box<Detector>),
}

impl RegionFilter {
    fn new(region: &WatchRegion) -> Result<Self, String> {
        let (width,height) = region.size();
        if region.request["algorithm"] == "scene" {
            return Ok(Self::Scene(Box::new(Detector::new(width,height))));
        }
        let focus = parse_focus(region.request.get("focus_color").cloned(),region.request.get("color_tolerance").cloned(),true)?;
        if focus.is_some() || (!region.explicit() && width*height > 630_000) {
            return Ok(Self::Local(LocalDetector::new(width,height,focus)));
        }
        Ok(Self::Auto(AutoFilter::new(width,height)?))
    }
}

impl WatchRegion {
    pub(crate) fn explicit(&self) -> bool { self.request.get("algorithm").is_some() }

    pub(crate) fn map(request: &Value, width: usize, height: usize) -> Result<Self, String> {
        if width == 0 || height == 0 { return Err("局部跟踪来源为空".into()); }
        let bounds = if request.get("algorithm").is_some() && request.get("x").is_none() {
            [0,0,width,height]
        } else {
            let number = |key: &str| request[key].as_u64().and_then(|v| usize::try_from(v).ok()).ok_or("局部跟踪坐标无效");
            let (rw,rh) = (number("reference_width")?,number("reference_height")?);
            let (x,y,w,h) = (number("x")?,number("y")?,number("width")?,number("height")?);
            if rw == 0 || rh == 0 || w == 0 || h == 0 || x.checked_add(w).is_none_or(|v| v>rw) || y.checked_add(h).is_none_or(|v| v>rh) {
                return Err("局部跟踪矩形未覆盖有效画面".into());
            }
            [x*width/rw,y*height/rh,((x+w)*width).div_ceil(rw),((y+h)*height).div_ceil(rh)]
        };
        if request.get("algorithm").is_none() && (bounds[2]-bounds[0])*(bounds[3]-bounds[1]) > 1260*720 {
            return Err("局部跟踪矩形超过原分辨率像素预算".into());
        }
        Ok(Self { request: request.clone(), bounds })
    }

    pub(crate) fn size(&self) -> (usize,usize) {
        let [x,y,right,bottom] = self.bounds;
        let (w,h) = (right-x,bottom-y);
        if !self.explicit() { return (w,h); }
        let scale = (MAX_PIXELS as f64/(w*h) as f64).sqrt().min(1.).min(4096./w as f64).min(4096./h as f64);
        (((w as f64*scale).floor() as usize).max(1),((h as f64*scale).floor() as usize).max(1))
    }

    pub(crate) fn info(&self, source_size: [usize;2], revision: u64, method: &str) -> Value {
        let mut info = self.request.clone();
        info["method"] = json!(method);
        if self.explicit() {
            let [x,y,right,bottom] = self.bounds;
            let (width,height) = self.size();
            info["source_bounds"] = json!(self.bounds);
            info["source_width"] = json!(source_size[0]);
            info["source_height"] = json!(source_size[1]);
            info["original_width"] = json!(right-x);
            info["original_height"] = json!(bottom-y);
            info["actual_width"] = json!(width);
            info["actual_height"] = json!(height);
            info["region_revision"] = json!(revision);
            if (width,height) != (right-x,bottom-y) { info["size_adjustment"] = json!("area_or_edge_limit"); }
        }
        info
    }

    /// 控制回执仅证实当前几何和适配尺寸；实际检测结果以留帧回执为准。
    pub(crate) fn configured_info(&self, source_size:[usize;2]) -> Value {
        let mut info=self.info(source_size,0,"configured");
        if let Some(fields)=info.as_object_mut() {
            fields.remove("method");
            fields.remove("region_revision");
        }
        info
    }

    pub(crate) fn crop(&self, source: &OriginalFrame) -> Vec<u8> {
        let mut rgb = Vec::new();
        self.crop_into(source,&mut rgb);
        rgb
    }

    fn crop_into(&self, source: &OriginalFrame, rgb: &mut Vec<u8>) {
        let [x,y,right,bottom] = self.bounds;
        let (width,height) = self.size();
        rgb.clear();
        rgb.reserve(width*height*3);
        if (width,height) == (right-x,bottom-y) {
            for row in y..bottom {
                let start = row*source.width*3;
                rgb.extend_from_slice(&source.rgb[start+x*3..start+right*3]);
            }
        } else {
            for row in 0..height {
                let sy = y+(2*row+1)*(bottom-y)/(2*height);
                for col in 0..width {
                    let sx = x+(2*col+1)*(right-x)/(2*width);
                    let i = (sy*source.width+sx)*3;
                    rgb.extend_from_slice(&source.rgb[i..i+3]);
                }
            }
        }
    }
}

impl Track {
    fn view(&self, method: &str) -> WatchView {
        let (width,height) = self.region.size();
        WatchView { info: self.region.info(self.source_size,self.revision,method),width,height }
    }
    fn finish(&mut self) -> Vec<(Frame,WatchView)> {
        let RegionFilter::Scene(scene) = &mut self.filter else { return Vec::new(); };
        scene.finish().into_iter().map(|mut item| {
            item.frame.t -= self.origin;
            (item.frame,self.view(item.via))
        }).collect()
    }
}

#[derive(Default)]
pub(super) struct Tracks {
    list: Vec<Track>,
    revision: u64,
}

impl Tracks {
    pub fn configure(&mut self, regions: &[WatchRegion], width: usize, height: usize) -> Result<Vec<(Frame,WatchView)>, String> {
        if self.list.iter().map(|track| &track.region).eq(regions)
            && self.list.iter().all(|track| track.source_size == [width,height]) {
            return Ok(Vec::new());
        }
        let mut added = Vec::new();
        for region in regions {
            let [x,y,right,bottom] = region.bounds;
            if x >= right || y >= bottom || right > width || bottom > height { return Err("局部跟踪范围超出原观察画面".into()); }
            if !self.list.iter().any(|track| &track.region == region && track.source_size == [width,height]) {
                self.revision += 1;
                added.push(Track { region:region.clone(),filter:RegionFilter::new(region)?,pixels:Vec::new(),revision:self.revision,source_size:[width,height],origin:0. });
            }
        }
        self.list.extend(added);
        let retained = regions.iter().map(|region| {
            let index = self.list.iter().position(|track| &track.region == region && track.source_size == [width,height]).expect("已验证区域实例");
            self.list.swap_remove(index)
        }).collect();
        let discarded = self.finish();
        self.list = retained;
        Ok(discarded)
    }

    pub fn finish(&mut self) -> Vec<(Frame,WatchView)> {
        self.list.iter_mut().flat_map(Track::finish).collect()
    }

    pub fn select(&mut self, source: &Frame, original: &OriginalFrame) -> Result<Vec<(Frame,WatchView)>,String> {
        let mut changes = Vec::new();
        for track in &mut self.list {
            let [x,y,right,bottom] = track.region.bounds;
            track.region.crop_into(original,&mut track.pixels);
            let make = |rgb,t| Frame { rgb,t,captured_at:source.captured_at,device_time_us:source.device_time_us,
                monitor_bounds:json!([source.monitor_bounds[0].as_i64().unwrap_or(0)+x as i64,
                    source.monitor_bounds[1].as_i64().unwrap_or(0)+y as i64,
                    source.monitor_bounds[0].as_i64().unwrap_or(0)+right as i64,
                    source.monitor_bounds[1].as_i64().unwrap_or(0)+bottom as i64]) };
            let method = match &mut track.filter {
                RegionFilter::Auto(filter) => { let result=filter.push(&track.pixels)?;result.changed.then_some(result.method) }
                RegionFilter::Local(filter) => filter.select(&track.pixels).map(|method| if method == "start" { if track.region.request.get("focus_color").is_some() { "focus_color" } else { "local" } } else { method }),
                RegionFilter::Scene(scene) => {
                    let absolute = source.device_time_us as f64/1e6;
                    track.origin = absolute-source.t;
                    let selected = scene.push(make(std::mem::take(&mut track.pixels),absolute));
                    for mut item in selected {
                        item.frame.t -= track.origin;
                        changes.push((item.frame,track.view(item.via)));
                    }
                    None
                }
            };
            if let Some(method) = method {
                changes.push((make(track.pixels.clone(),source.t),track.view(method)));
            }
        }
        Ok(changes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_explicit_source_adapts_to_area_and_reports_original_geometry() {
        let region=WatchRegion::map(&json!({"name":"full","algorithm":"adaptive"}),3840,2160).unwrap();
        assert_eq!(region.bounds,[0,0,3840,2160]);
        assert_eq!(region.size(),(1280,720));
        let info=region.info([3840,2160],2,"local");
        assert_eq!(info["original_width"],3840);
        assert_eq!(info["actual_width"],1280);
        assert_eq!(info["size_adjustment"],"area_or_edge_limit");
        assert!(info.get("x").is_none());
    }

    #[test]
    fn maps_reference_content_directly_to_non_widescreen_source_edges() {
        let row = json!({"name":"edge","x":319,"y":239,"width":1,"height":1,
            "reference_width":320,"reference_height":240});
        let before = WatchRegion::map(&row,320,240).unwrap();
        assert_eq!(before.bounds,[319,239,320,240]);
        let resized = WatchRegion::map(&row,640,480).unwrap();
        assert_eq!(resized.bounds,[638,478,640,480]);
        let shifted = WatchRegion::map(&row,480,640).unwrap();
        assert_eq!(shifted.bounds,[478,637,480,640]);
        let mut pixels = vec![0;320*240*3];
        pixels[(320*240-1)*3..].copy_from_slice(&[1,2,3]);
        let original = OriginalFrame {rgb:pixels.into(),width:320,height:240};
        assert_eq!(before.crop(&original),vec![1,2,3]);
    }
}
