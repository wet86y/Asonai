//! AnchorMap（屏幕固定边缘候选图）。不依赖颜色、模板或已知区域。
//! 每像素保留最近十帧四种方向的强对比历史。静止的场景边缘同样可能入选。
use super::MAX_PIXELS;

#[derive(Default)]
struct History([u16; 4]);

/// 每个实例只处理同一来源、同一尺寸及连续时序。
pub struct AnchorMap {
    width: usize,          // width（画面宽度）。
    height: usize,         // height（画面高度）。
    luma: Vec<i16>,        // luma（亮度近似值）。
    history: Vec<History>, // history（各方向符号的命中历史）。
    mask: Vec<u8>,         // mask（屏幕位置稳定的边缘，每像素 0 或 1）。
}

impl AnchorMap {
    pub fn new(width: usize, height: usize) -> Result<Self, &'static str> {
        let n = width
            .checked_mul(height)
            .filter(|&n| width >= 3 && height >= 3 && n <= MAX_PIXELS)
            .ok_or("尺寸太小或超过单路像素预算")?;
        Ok(Self {
            width,
            height,
            luma: vec![0; n],
            history: (0..n).map(|_| History::default()).collect(),
            mask: vec![0; n],
        })
    }

    /// reset（清空历史）。切换目标、跳转和不连续的采集段必须分别处理。
    pub fn reset(&mut self) {
        self.mask.fill(0);
        self.luma.fill(0);
        for h in &mut self.history {
            h.0.fill(0);
        }
    }

    /// push（输入紧密排列的红绿蓝像素）。只返回候选点，不确认这些点的语义。
    pub fn push(&mut self, rgb: &[u8]) -> Result<&[u8], &'static str> {
        if rgb.len() != self.mask.len() * 3 {
            return Err("像素长度与画面尺寸不匹配");
        }
        for (p, y) in rgb.chunks_exact(3).zip(&mut self.luma) {
            *y = (p[0] as i16 * 3 + p[1] as i16 * 6 + p[2] as i16) / 10;
        }
        let w = self.width;
        for row in 1..self.height - 1 {
            for i in (row * w + 1)..((row + 1) * w - 1) {
                let dx = self.luma[i + 1] - self.luma[i - 1];
                let dy = self.luma[i + w] - self.luma[i - w];
                let mut stationary = false;
                for (bits, d) in self.history[i].0.iter_mut().zip([dx, -dx, dy, -dy]) {
                    *bits = ((*bits << 1) | u16::from(d >= 24)) & 0x03ff;
                    stationary |= d >= 24 && bits.count_ones() >= 8;
                }
                self.mask[i] = u8::from(stationary);
            }
        }
        Ok(&self.mask)
    }
}
