//! 选区局部变化检测。只比较触发信号，交付的画面始终保留原有颜色。
//! 使用重叠小块统计，不用整张画布的面积归一化，字幕条的黑边不会稀释分数。

const STRIDE: usize = 8; // STRIDE（相邻检测块起点间的像素数），块宽高均为两倍步长。
const MIN_CHANGED: u8 = 8; // MIN_CHANGED（同一块内的最少有效变化像素数）。
const CHANNEL_DELTA: u8 = 32; // CHANNEL_DELTA（普通局部检测的单通道变化下限）。

pub(super) struct LocalDetector {
    width: usize,                  // width（画布宽度）。
    focus: Option<([u8; 3], u8)>,  // focus（专注色及每个红绿蓝分量的容差）。
    baseline: Vec<u8>,             // baseline（上次留帧的像素或专注色掩码）。
    mask: Vec<u8>,                 // mask（本帧专注色命中位置）。
    counts: Vec<u8>,               // counts（重叠块变化计数，逐帧复用）。
}

impl LocalDetector {
    pub(super) fn new(width: usize, height: usize, focus: Option<([u8; 3], u8)>) -> Self {
        Self {
            width,
            focus,
            baseline: Vec::new(),
            mask: Vec::new(),
            counts: vec![0; (width.div_ceil(STRIDE) + 1) * (height.div_ceil(STRIDE) + 1)],
        }
    }

    /// select（判断当前帧是否保留）。按上次保留内容比较，缓慢累积的小变化仍可触发。
    pub(super) fn select(&mut self, rgb: &[u8]) -> Option<&'static str> {
        let width = self.width;
        let first = self.baseline.is_empty();
        if let Some((color, tolerance)) = self.focus {
            self.mask.clear();
            self.mask.extend(rgb.chunks_exact(3).map(|p| {
                u8::from(p[0].abs_diff(color[0]) <= tolerance
                    && p[1].abs_diff(color[1]) <= tolerance
                    && p[2].abs_diff(color[2]) <= tolerance)
            }));
            if !first {
                let old = &self.baseline;
                let new = &self.mask;
                if old == new || !clustered(width, &mut self.counts, old.iter().zip(new)
                    .enumerate().filter_map(|(i, (a, b))| {
                        if a == b { return None; }
                        // 透明底变化可能令抗锯齿边缘进出色域。忽略仍贴着原色块的一像素边缘。
                        let other = if *a != 0 { new } else { old };
                        (!touches(other, i, width)).then_some(i)
                    })) {
                    return None;
                }
            }
            std::mem::swap(&mut self.mask, &mut self.baseline);
        } else {
            if !first && (self.baseline == rgb || !clustered(width, &mut self.counts,
                self.baseline.chunks_exact(3).zip(rgb.chunks_exact(3)).enumerate()
                    .filter_map(|(i, (a, b))| {
                        (a[0].abs_diff(b[0]) >= CHANNEL_DELTA
                            || a[1].abs_diff(b[1]) >= CHANNEL_DELTA
                            || a[2].abs_diff(b[2]) >= CHANNEL_DELTA).then_some(i)
                    }))) {
                return None;
            }
            self.baseline.clear();
            self.baseline.extend_from_slice(rgb);
        }
        Some(if first { "start" } else if self.focus.is_some() { "focus_color" } else { "local" })
    }
}

fn touches(mask: &[u8], i: usize, width: usize) -> bool {
    (i >= width && mask[i - width] != 0)
        || (i + width < mask.len() && mask[i + width] != 0)
        || (i % width != 0 && mask[i - 1] != 0)
        || (i % width + 1 < width && mask[i + 1] != 0)
}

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
