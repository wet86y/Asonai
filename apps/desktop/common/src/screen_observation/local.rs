//! 旧版单框与新区域使用同一自适应筛选。仅超大旧画布保留分块差分兼容。
use asonai_overlay_filter::AutoFilter;

pub(super) struct LocalDetector {
    width: usize,
    auto: Option<AutoFilter>,
    baseline: Vec<u8>,
    counts: Vec<u8>,
    first: bool,
}

impl LocalDetector {
    pub(super) fn new(width: usize, height: usize) -> Self {
        Self { width, auto: AutoFilter::new(width, height).ok(), baseline: Vec::new(),
            counts: Vec::new(), first: true }
    }

    pub(super) fn select(&mut self, rgb: &[u8]) -> Option<&'static str> {
        let first = std::mem::take(&mut self.first);
        if let Some(auto) = &mut self.auto {
            if !auto.push(rgb).ok()?.changed { return None; }
        } else {
            let width = self.width;
            if first {
                self.counts.resize((width.div_ceil(STRIDE)+1) * ((rgb.len()/3/width).div_ceil(STRIDE)+1), 0);
            } else if !clustered(width, &mut self.counts, self.baseline.chunks_exact(3)
                .zip(rgb.chunks_exact(3)).enumerate().filter_map(|(i,(a,b))|
                    (0..3).any(|k| a[k].abs_diff(b[k]) >= 32).then_some(i))) {
                return None;
            }
            self.baseline.clear();
            self.baseline.extend_from_slice(rgb);
        }
        Some(if first { "start" } else { "local" })
    }
}

const STRIDE: usize = 8;
const MIN_CHANGED: u8 = 8;

fn clustered(width: usize, counts: &mut [u8], changed: impl Iterator<Item = usize>) -> bool {
    counts.fill(0);
    let columns = width.div_ceil(STRIDE) + 1;
    for i in changed {
        let block = (i / width / STRIDE) * columns + i % width / STRIDE;
        // 每个像素落在四个相邻的 16 × 16 块中，避免状态灯正好跨越分块边界。
        for index in [block, block + 1, block + columns, block + columns + 1] {
            counts[index] += 1;
            if counts[index] >= MIN_CHANGED { return true; }
        }
    }
    false
}
