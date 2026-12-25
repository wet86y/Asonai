//! 预选区域的连续叠层筛选，纯内存、单路、无外部依赖。
//! 帧输入按行紧密排列，RGB（红绿蓝）各一字节。一个实例只能用于一个连续的选区。
//! 不含采集、权限、识别、模型请求或展示。上一批输出仅借用本实例的掩码。
#![doc = include_str!("README.md")]
mod anchors;
mod auto;
mod stroke;
pub use anchors::AnchorMap;
pub use auto::{AutoDecision, AutoFilter};

pub const MAX_PIXELS: usize = 1280 * 720; // MAX_PIXELS（单路最大像素预算）。

/// Reason（本帧判定原因）。首个观察到的候选只建立基准。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Baseline,  // Baseline（基准或预热）。
    Unchanged, // Unchanged（未见有效变化）。
    Shape,     // Shape（笔画或色块位置、面积变化）。
    Detail,    // Detail（细节集中变化）。
    Color,     // Color（主色变化）。
}

/// Observation（筛选结果）。掩码不替换原图，不能作为文字识别结果。
pub struct Observation<'a> {
    pub changed: bool,    // changed（是否建议保留当前帧）。
    pub reason: Reason,   // reason（判定原因）。
    pub mask: &'a [u8],   // mask（当前候选前景，每像素 0 或 1）。
    pub threshold: usize, // threshold（本帧分割阈值，不同模式量纲不同）。
}

/// OverlayFilter（固定选区的有状态筛选器），每个选区的状态互相独立。
pub struct OverlayFilter {
    width: usize,                     // width（选区像素宽度）。
    height: usize,                    // height（选区像素高度）。
    strokes: Option<stroke::Strokes>, // strokes（时序笔画检测状态，固定面板无需）。
    baseline: Vec<u8>,                // baseline（上次确认的空间分布）。
    mask: Vec<u8>,                    // mask（本次前景分布）。
    ink: Option<[u8; 3]>,             // ink（上次确认的主色）。
    started: bool,                    // started（已建立基准）。
}

impl OverlayFilter {
    /// new（自动笔画模式）。适合固定位置、细笔画的屏幕叠字。
    pub fn new(width: usize, height: usize) -> Result<Self, &'static str> {
        if width < 12 || height < 12 {
            return Err("笔画模式宽高均须至少 12 像素");
        }
        let mut filter = Self::for_panel(width, height)?;
        filter.strokes = Some(stroke::Strokes::new(width, height));
        Ok(filter)
    }

    /// for_panel（固定彩色面板模式）。使用颜色通道跨度，适用于中性背景的彩色数字或指示条。
    pub fn for_panel(width: usize, height: usize) -> Result<Self, &'static str> {
        let size = width
            .checked_mul(height)
            .filter(|&n| n > 0 && n <= MAX_PIXELS)
            .ok_or("选区为空或超过单路像素预算")?;
        Ok(Self {
            width,
            height,
            strokes: None,
            baseline: vec![0; size],
            mask: vec![0; size],
            ink: None,
            started: false,
        })
    }

    /// reset（换目标、跳转或缺帧后清空历史）。尺寸改变时另建实例。
    pub fn reset(&mut self) {
        self.baseline.fill(0);
        self.mask.fill(0);
        self.ink = None;
        self.started = false;
        if let Some(s) = &mut self.strokes {
            s.reset();
        }
    }

    /// push（输入一帧）。输入错误时保留历史。无睡眠或外部调用，最多使用本帧及既有历史。
    pub fn push(&mut self, rgb: &[u8]) -> Result<Observation<'_>, &'static str> {
        if rgb.len() != self.mask.len() * 3 {
            return Err("像素长度与选区尺寸不匹配");
        }
        let (threshold, ink, uniform) = if let Some(strokes) = &mut self.strokes {
            strokes.extract(rgb, self.width, self.height, &mut self.mask)
        } else {
            let mut hist = [0usize; 256];
            for (dst, pixel) in self.mask.iter_mut().zip(rgb.chunks_exact(3)) {
                *dst = pixel[0].max(pixel[1]).max(pixel[2]) - pixel[0].min(pixel[1]).min(pixel[2]);
                hist[*dst as usize] += 1;
            }
            let threshold = otsu(&hist).max(32);
            for v in &mut self.mask {
                *v = u8::from(*v as usize >= threshold);
            }
            let (ink, uniform) = dominant(rgb, &self.mask);
            (threshold, ink, uniform)
        };
        let reason = if !self.started {
            // 笔画模式第一帧尚无跨帧证据，第二帧构成首个有效基准。
            if self.strokes.is_none() || self.strokes.as_ref().is_some_and(|s| s.ready()) {
                self.started = true;
                self.baseline.copy_from_slice(&self.mask);
                self.ink = ink;
            }
            Reason::Baseline
        } else {
            let color_change = match (self.ink, ink) {
                (Some(a), Some(b)) => uniform && (0..3).any(|k| a[k].abs_diff(b[k]) > 64),
                _ => false,
            };
            let shape = if let Some(strokes) = &mut self.strokes {
                strokes.compare(
                    self.width,
                    &self.mask,
                    &self.baseline,
                    uniform && self.ink == ink,
                )
            } else {
                panel_change(&self.mask, &self.baseline, self.width, self.height)
            };
            if color_change && shape == Reason::Unchanged {
                Reason::Color
            } else {
                shape
            }
        };
        let changed = matches!(reason, Reason::Shape | Reason::Detail | Reason::Color);
        if changed {
            self.baseline.copy_from_slice(&self.mask);
            self.ink = ink;
        }
        Ok(Observation {
            changed,
            reason,
            mask: &self.mask,
            threshold,
        })
    }
}

// 同一数字面板整体偏移至相邻像素时，只要一次统一平移就能解释变化便保留旧基准。
// 画布外视为空，不裁去边缘差异。目标面积已明显变化时，无须尝试配准。
fn panel_change(current: &[u8], previous: &[u8], width: usize, height: usize) -> Reason {
    if current == previous {
        return Reason::Unchanged;
    }
    let (mut delta, mut a, mut b) = (0usize, 0usize, 0usize);
    for (&p, &q) in current.iter().zip(previous) {
        delta += (p ^ q) as usize;
        a += p as usize;
        b += q as usize;
    }
    let threshold = (a + b).div_ceil(100).max(4);
    if delta < threshold {
        return Reason::Unchanged;
    }
    if a.abs_diff(b) >= threshold {
        return Reason::Shape;
    }
    for (dx, dy) in [
        (1, 0),
        (-1, 0),
        (0, 1),
        (0, -1),
        (1, 1),
        (-1, -1),
        (1, -1),
        (-1, 1),
    ] {
        let cols = width - usize::from(dx != 0);
        let rows = height - usize::from(dy != 0);
        let left = usize::from(dx < 0) + width * usize::from(dy < 0);
        let right = usize::from(dx > 0) + width * usize::from(dy > 0);
        let mut overlap = 0;
        for row in 0..rows {
            let start = row * width;
            let x = &current[start + left..start + left + cols];
            let y = &previous[start + right..start + right + cols];
            overlap += x
                .iter()
                .zip(y)
                .map(|(p, q)| (p & q) as usize)
                .sum::<usize>();
        }
        if a + b - 2 * overlap < threshold {
            return Reason::Unchanged;
        }
    }
    Reason::Shape
}

// 大津法，在 8 位强度直方图上最大化两类之间的方差。返回第一个高类值。
fn otsu(hist: &[usize; 256]) -> usize {
    let all = hist.iter().sum::<usize>();
    let sum = hist.iter().enumerate().map(|(i, &n)| i * n).sum::<usize>();
    let (mut best, mut at, mut n, mut s) = (0., 0, 0, 0);
    for (i, &v) in hist.iter().enumerate() {
        n += v;
        s += i * v;
        if n == 0 || n == all {
            continue;
        }
        let score =
            (s as f64 * all as f64 - sum as f64 * n as f64).powi(2) / (n as f64 * (all - n) as f64);
        if score > best {
            best = score;
            at = i;
        }
    }
    at + 1
}

// 主色以每通道 4 位量化。不把低支持度的背景颜色认作可靠的前景色。
fn dominant(rgb: &[u8], mask: &[u8]) -> (Option<[u8; 3]>, bool) {
    let mut hist = [0u32; 4096];
    let mut count = 0;
    for (p, &m) in rgb.chunks_exact(3).zip(mask) {
        if m == 0 {
            continue;
        }
        let b = ((p[0] as usize >> 4) << 8) | ((p[1] as usize >> 4) << 4) | (p[2] as usize >> 4);
        hist[b] += 1;
        count += 1;
    }
    if count < 32 {
        return (None, false);
    }
    let (bin, &support) = hist.iter().enumerate().max_by_key(|&(_, n)| n).unwrap();
    let ink = (support >= 32 && support * 4 >= count).then(|| {
        [
            8 + 16 * (bin >> 8) as u8,
            8 + 16 * ((bin >> 4) & 15) as u8,
            8 + 16 * (bin & 15) as u8,
        ]
    });
    (ink, support >= 32 && support * 2 >= count)
}

#[cfg(test)]
mod tests;
