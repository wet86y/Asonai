//! 自动选区筛选。每路独立保存画面历史和已确认目标，所有判定使用已有帧。
use super::{panel_change, OverlayFilter, Reason, MAX_PIXELS};

const STEP: usize = 8; // STEP（重叠检测块的步长），块宽高为步长的两倍。
const COLOR_DELTA: u8 = 32; // COLOR_DELTA（普通局部变化单通道下限）。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AutoDecision {
    pub changed: bool,       // changed（当前帧是否值得保留）。
    pub method: &'static str, // method（本帧使用的筛选策略）。
}

pub struct AutoFilter {
    width: usize,
    height: usize,
    previous: Vec<u8>, // previous（原始上一帧）。
    baseline: Vec<u8>, // baseline（上一次留帧）。
    counts: Vec<u16>,  // counts（重叠块内的有效变化像素数）。
    recolored: Vec<u16>, // recolored（同位置换色）：复用重叠块，不依赖全图主色。
    movement: Vec<u8>, // movement（检测块的近期连续运动证据）。
    age: Vec<u8>, // age（各像素颜色的连续稳定帧数）。
    strong: Vec<u16>, // strong（局部强反差），区分灯态反转与轻微明暗波动。
    motion: u8, // motion（广域运动历史）。
    slide: Option<(usize, usize, usize, isize)>, // slide（灰度移动边界的首尾位置、像素数和位移）。
    panel: OverlayFilter,
    ink: Option<Ink>, // ink（动态背景中的稳定前景色及其位置范围）。
    stroke: Option<OverlayFilter>,
    stroke_stable: u8,
    stroke_mask: Vec<u8>,
    scratch: Vec<u8>,
}

// Ink（稳定前景色）在画面中的范围使用右、下开区间。
struct Ink {
    color: [u8; 3],
    bounds: [usize; 4],
    baseline: Vec<u8>, // baseline（最后一次确认的该色形状）。
}

impl AutoFilter {
    pub fn new(width: usize, height: usize) -> Result<Self, &'static str> {
        let size = width.checked_mul(height)
            .filter(|&n| n > 0 && n <= MAX_PIXELS)
            .ok_or("选区为空或超过单路像素预算")?;
        let blocks = (width.div_ceil(STEP) + 1) * (height.div_ceil(STEP) + 1);
        Ok(Self {
            width, height,
            previous: Vec::new(),
            baseline: Vec::new(),
            counts: vec![0; blocks],
            recolored: vec![0; blocks],
            movement: vec![0; blocks],
            age: vec![0; size],
            strong: vec![0; blocks],
            motion: 0,
            slide: None,
            panel: OverlayFilter::for_panel(width, height)?,
            ink: None,
            stroke: None,
            stroke_stable: 0,
            stroke_mask: vec![0; size],
            scratch: vec![0; size],
        })
    }

    pub fn push(&mut self, rgb: &[u8]) -> Result<AutoDecision, &'static str> {
        let size = self.age.len();
        if rgb.len() != size * 3 {
            return Err("像素长度与选区尺寸不匹配");
        }
        let first = self.previous.is_empty();
        if first {
            self.panel.push(rgb)?;
            self.previous.extend_from_slice(rgb);
            self.baseline.extend_from_slice(rgb);
            return Ok(AutoDecision { changed: true, method: "local" });
        }

        let limit = size.min(8);
        let cols = self.width.div_ceil(STEP) + 1;
        self.counts.fill(0);
        self.recolored.fill(0);
        let mut moving = 0;
        let mut colored = 0;
        let mut previous_colored = 0;
        let mut residual = false;
        let (mut first_moved, mut last_moved, mut lighter, mut darker) = (size, 0, 0, 0);
        self.strong.fill(0);
        // 记录变化像素的主导颜色对。全框同色状态切换与空间运动使用不同的证据。
        let mut color_pair = 0;
        let mut pair_votes = 0usize;
        for (i, (p, q)) in rgb.chunks_exact(3).zip(self.previous.chunks_exact(3)).enumerate() {
            let delta = distance(p, q);
            if delta <= 4 {
                self.age[i] = self.age[i].saturating_add(1);
            } else {
                self.age[i] = 0;
            }
            colored += usize::from(chroma(p) >= 32);
            previous_colored += usize::from(chroma(q) >= 32);
            if delta >= COLOR_DELTA {
                moving += 1;
                add_block(&mut self.counts, cols, self.width, i);
                if delta >= 128 {
                    add_block(&mut self.strong, cols, self.width, i);
                }
                if chroma(p) < 32 && chroma(q) < 32 {
                    residual = true;
                    first_moved = first_moved.min(i);
                    last_moved = i;
                    if p > q { lighter += 1; } else { darker += 1; }
                }
                if chroma(p) >= 32 && chroma(q) >= 32 {
                    // 彩色形状可能完全没变，保留同一位置的显著换色证据。
                    add_block(&mut self.recolored, cols, self.width, i);
                    let pair = (bin(q) << 12) | bin(p);
                    if pair_votes == 0 {
                        color_pair = pair;
                        pair_votes = 1;
                    } else if pair == color_pair {
                        pair_votes += 1;
                    } else {
                        pair_votes -= 1;
                    }
                }
            }
        }
        let uniform_change = moving * 8 > size && pair_votes > 0 && {
            let matching = rgb.chunks_exact(3).zip(self.previous.chunks_exact(3))
                .filter(|(p,q)| distance(p,q) >= COLOR_DELTA
                    && chroma(p) >= 32 && chroma(q) >= 32
                    && ((bin(q) << 12) | bin(p)) == color_pair).count();
            matching * 10 >= moving * 9
        };
        // 广域运动可以掩盖真实的一次性目标改变。首次突变仍走局部差分。
        let distributed = self.width >= 128 && self.height >= 24
            && moving * 96 > size
            && self.counts.iter().filter(|&&count| count as usize >= limit).count() * 10 > self.counts.len();
        let broad = !uniform_change && size >= 256 && (moving * 8 > size || distributed);
        self.motion = if broad {
            (self.motion + 2).min(8)
        } else {
            self.motion.saturating_sub(1)
        };
        let dynamic = self.motion >= 4;
        let new_motion = !dynamic && broad;
        let has_quiet_change = self.counts.iter().zip(&self.movement)
            .any(|(&n, &m)| n as usize >= limit && m <= 1);
        // 亮块平移时亮起、熄灭面积相等，边界连续同向移动。其它位置出现独立
        // 笔画或换色会打破这种平衡，立即交给局部检测。停止后仍和上次留帧比较。
        let mut sliding = false;
        if !broad && moving >= limit && lighter == darker && lighter + darker == moving {
            let mut shift = 0;
            if let Some((first,last,count,prior)) = self.slide {
                shift = first_moved as isize - first as isize;
                sliding = shift != 0 && shift == prior && moving == count &&
                    last_moved as isize - last as isize == shift;
            }
            self.slide = Some((first_moved,last_moved,moving,shift));
        } else {
            self.slide = None;
        }
        // 小块强反差连续反转时保留原帧，包括两灯互换及同框其它位置的运动。
        let strong_signal = !broad && moving <= 256 && !dynamic && self.strong.iter().zip(&self.counts)
            .any(|(&n,&total)| n as usize >= limit && n == total);
        let local_color = self.recolored.iter().zip(&self.movement)
            .any(|(&n, &m)| n as usize >= limit && m <= 2);
        // 反复闪烁的灰块不应使其它安静位置的单帧事件丢失。
        let repeated_motion = !broad && residual && moving >= limit && !has_quiet_change
            && self.counts.iter().zip(&self.movement)
                .all(|(&n, &m)| (n as usize) < limit || m >= 4);
        for (m, &n) in self.movement.iter_mut().zip(&self.counts) {
            *m = if n as usize >= limit {
                (*m + 2).min(8)
            } else {
                m.saturating_sub(1)
            };
        }

        let panel_result = self.panel.push(rgb)?;
        // 背景以中性色为主，且没有明显灰度内容同时变动时，彩色掩码才可解释变化。
        // 紧凑彩色数字框中，稳定且占有一定面积的颜色才足以优先采用面板。
        let tight_panel = self.width <= 96 && self.height <= 40
            && colored.min(previous_colored) * 8 >= size
            && colored.max(previous_colored) * 3 < size * 2;
        let panel_ok = size >= 16 && colored * 3 < size
            && previous_colored * 3 < size && colored.max(previous_colored) >= 4
            && !dynamic && !residual;
        let panel_changed = panel_result.changed;

        let mut low = (self.width, self.height);
        let mut high = (0, 0);
        self.counts.fill(0);
        for (i, (p, q)) in rgb.chunks_exact(3).zip(self.baseline.chunks_exact(3)).enumerate() {
            if distance(p, q) >= COLOR_DELTA {
                let (x,y) = (i % self.width, i / self.width);
                low = (low.0.min(x), low.1.min(y));
                high = (high.0.max(x), high.1.max(y));
                add_block(&mut self.counts, cols, self.width, i);
            }
        }
        let local = self.counts.iter().any(|&n| n as usize >= limit);
        // 仅在一条像素线上扩缩既有边缘。独立细笔画旁没有相同前景，仍按留帧基准累计。
        let edge = local && (low.0 == high.0 || low.1 == high.1) && (low.0..=high.0).all(|x|
            (low.1..=high.1).all(|y| {
                let i = (y*self.width+x)*3;
                let a = &rgb[i..i+3];
                let b = &self.baseline[i..i+3];
                if distance(a,b) < COLOR_DELTA { return true; }
                let neighbors = if low.0 == high.0 {
                    [x.checked_sub(1).map(|_| i-3), (x+1 < self.width).then_some(i+3)]
                } else {
                    [y.checked_sub(1).map(|_| i-self.width*3), (y+1 < self.height).then_some(i+self.width*3)]
                };
                let [Some(left),Some(right)] = neighbors else { return false; };
                let stable = |j:usize, color:&[u8]| distance(&rgb[j..j+3],color) < COLOR_DELTA &&
                    distance(&self.baseline[j..j+3],color) < COLOR_DELTA;
                (stable(left,a) && stable(right,b)) || (stable(left,b) && stable(right,a))
            }));
        let mut decision = AutoDecision { changed: local, method: "local" };
        if uniform_change {
            decision = AutoDecision { changed: local, method: "local" };
        } else if tight_panel {
            decision = AutoDecision { changed: panel_changed, method: "panel" };
        } else if dynamic {
            // 运动干扰持续时，普通差分只接受此前安静的局部产生的非全局变化。
            decision.changed = local && !broad && has_quiet_change;
            if let Some(ink) = &mut self.ink {
                fill_ink(&mut self.scratch, rgb, self.width, ink);
                let changed = panel_change(&self.scratch, &ink.baseline, self.width, self.height)
                    != Reason::Unchanged;
                if changed {
                    ink.baseline.copy_from_slice(&self.scratch);
                }
                decision = AutoDecision { changed: changed || decision.changed, method: "ink" };
            } else if let Some(ink) = learn_ink(rgb, &self.age, self.width, self.height) {
                // 入选只建立基准，不因策略变化额外触发。
                self.ink = Some(ink);
                self.stroke = None;
                self.stroke_stable = 0;
            } else if self.width >= 12 && self.height >= 12 {
                // 透明或非均匀颜色的笔画只有连续取得相近、稀疏的空间候选后才启用。
                let stroke = self.stroke.get_or_insert_with(|| {
                    OverlayFilter::new(self.width, self.height).expect("已验证选区尺寸")
                });
                let obs = stroke.push(rgb)?;
                let count = obs.mask.iter().filter(|&&p| p != 0).count();
                let overlap = obs.mask.iter().zip(&self.stroke_mask)
                    .filter(|&(&a, &b)| a != 0 && b != 0)
                    .count();
                let credible = count >= 32 && count * 8 < size;
                let active = self.stroke_stable >= 4;
                if credible && overlap * 5 >= count * 4 {
                    self.stroke_stable = (self.stroke_stable + 1).min(6);
                } else if !active || !obs.changed {
                    self.stroke_stable = self.stroke_stable.saturating_sub(1);
                }
                self.stroke_mask.copy_from_slice(obs.mask);
                if active && credible {
                    decision = AutoDecision {
                        changed: obs.changed || decision.changed,
                        method: "stroke",
                    };
                }
            }
        } else {
            // 运动消退时退出时序策略。局部差分的参考始终是上一次真正留帧。
            if self.ink.take().is_some() || self.stroke.take().is_some() {
                // 退出动态模式时原图可能已换背景，不能把算法切换当成目标变化。
                // 当前原图证据仍由新旧连续采样比较。
                decision.changed &= moving >= limit && !new_motion;
            }
            self.stroke_stable = 0;
            if panel_ok && (colored > 0 || previous_colored > 0) {
                decision = AutoDecision {
                    changed: panel_changed && (local || moving > 0),
                    method: "panel",
                };
            }
        }
        // 彩色检测和笔画检测自有参考。对于没有新原始证据的换档，不额外发出事件；
        // 笔画的投票可能在第二帧才确认真实变化，因此单独保留它的时序输出。
        if (local_color || strong_signal && local || moving*10 > size*9 && residual && colored == 0 && previous_colored == 0)
            && !uniform_change {
            decision.changed = true;
        } else if repeated_motion && decision.method == "local" && !uniform_change {
            decision.changed = false;
        }
        if (decision.method == "local" && (edge || sliding)) ||
            (decision.method == "panel" && !dynamic && !local && !tight_panel) ||
            (rgb == self.previous && decision.method != "stroke" && !local) {
            decision.changed = false;
        }
        if decision.changed {
            self.baseline.copy_from_slice(rgb);
        }
        self.previous.copy_from_slice(rgb);
        Ok(decision)
    }
}

fn distance(a: &[u8], b: &[u8]) -> u8 {
    a[0].abs_diff(b[0]).max(a[1].abs_diff(b[1])).max(a[2].abs_diff(b[2]))
}
fn chroma(p: &[u8]) -> u8 {
    p[0].max(p[1]).max(p[2]) - p[0].min(p[1]).min(p[2])
}
fn add_block(counts: &mut [u16], cols: usize, width: usize, i: usize) {
    let block = i / width / STEP * cols + i % width / STEP;
    for index in [block, block + 1, block + cols, block + cols + 1] {
        counts[index] += 1;
    }
}

fn bin(p: &[u8]) -> usize {
    ((p[0] as usize >> 4) << 8) | ((p[1] as usize >> 4) << 4) | (p[2] as usize >> 4)
}

fn learn_ink(rgb: &[u8], age: &[u8], w: usize, h: usize) -> Option<Ink> {
    let mut total = [0u32; 4096];
    let mut stable = [0u32; 4096];
    for (p, &a) in rgb.chunks_exact(3).zip(age) {
        let k = bin(p);
        total[k] += 1;
        if a >= 4 {
            stable[k] += 1;
        }
    }
    let minimum = 10;
    let (k, _) = stable.iter().enumerate()
        .filter(|&(k, &n)| n >= minimum && n * 3 >= total[k]
            && total[k] as usize * 12 < age.len())
        .max_by_key(|&(_, &n)| n)?;
    let mut bounds = [w, h, 0, 0];
    let mut sums = [0u64; 3];
    let mut samples = 0;
    for (i, (p, &a)) in rgb.chunks_exact(3).zip(age).enumerate() {
        if a < 4 || bin(p) != k {
            continue;
        }
        let (x, y) = (i % w, i / w);
        bounds[0] = bounds[0].min(x);
        bounds[1] = bounds[1].min(y);
        bounds[2] = bounds[2].max(x + 1);
        bounds[3] = bounds[3].max(y + 1);
        for c in 0..3 {
            sums[c] += p[c] as u64;
        }
        samples += 1;
    }
    let support_area = (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]);
    // 排除稀疏散布在背景各处、仅恰好同色的像素。
    if support_area > samples as usize * 20 {
        return None;
    }
    bounds = [
        bounds[0].saturating_sub(12),
        bounds[1].saturating_sub(12),
        (bounds[2] + 12).min(w),
        (bounds[3] + 12).min(h),
    ];
    let mut ink = Ink {
        color: sums.map(|s| (s / samples) as u8),
        bounds,
        baseline: vec![0; age.len()],
    };
    let mut baseline = std::mem::take(&mut ink.baseline);
    fill_ink(&mut baseline, rgb, w, &ink);
    ink.baseline = baseline;
    Some(ink)
}

fn fill_ink(mask: &mut [u8], rgb: &[u8], w: usize, ink: &Ink) {
    mask.fill(0);
    let [left, top, right, bottom] = ink.bounds;
    for y in top..bottom {
        for x in left..right {
            let i = y * w + x;
            mask[i] = u8::from(distance(&rgb[i * 3..i * 3 + 3], &ink.color) <= 12);
        }
    }
}
