//! 屏幕笔画的时序分离。连续三帧按极性投票，从支持该极性的帧估计主色。
//! 所有逐像素历史和工作缓冲按选区大小预分配，单帧不保留输入引用。
use super::{dominant, otsu, Reason};

pub(super) struct Strokes {
    previous: Vec<u8>,  // previous（上一帧颜色）。
    last: Vec<i8>,      // last（上一帧笔画极性）。
    older: Vec<i8>,     // older（上上帧笔画极性）。
    score: Vec<i16>,    // score（局部明暗对比）。
    visited: Vec<bool>, // visited（连通域遍历标志）。
    queue: Vec<usize>,  // queue（当前连通域）。
    cells: Vec<usize>,  // cells（相异笔画的局部计数）。
    history: u8,        // history（已取得的历史帧数量，饱和至 2）。
}

impl Strokes {
    pub(super) fn new(width: usize, height: usize) -> Self {
        let n = width * height;
        Self {
            previous: vec![0; n * 3],
            last: vec![0; n],
            older: vec![0; n],
            score: vec![0; n],
            visited: vec![false; n],
            queue: Vec::with_capacity(n),
            cells: vec![0; width.div_ceil(32) * height.div_ceil(32)],
            history: 0,
        }
    }

    pub(super) fn reset(&mut self) {
        self.history = 0;
        self.previous.fill(0);
        self.last.fill(0);
        self.older.fill(0);
        self.queue.clear();
        self.score.fill(0);
    }
    pub(super) fn ready(&self) -> bool {
        self.history >= 2
    }

    pub(super) fn extract(
        &mut self,
        rgb: &[u8],
        w: usize,
        h: usize,
        mask: &mut [u8],
    ) -> (usize, Option<[u8; 3]>, bool) {
        if self.history == 0 {
            self.previous.copy_from_slice(rgb);
        }
        let mut jitter = 0usize;
        for y in 5..h - 5 {
            for x in 5..w - 5 {
                let i = y * w + x;
                let mut peak = 0i16;
                // 取中心相对两侧颜色区间的有符号残差，单条阶跃边缘不算笔画。
                for step in [2, 4, 2 * w, 4 * w] {
                    let mut value = 0i16;
                    for c in 0..3 {
                        let p = rgb[i * 3 + c];
                        let a = rgb[(i - step) * 3 + c];
                        let b = rgb[(i + step) * 3 + c];
                        value += p as i16 - p.clamp(a.min(b), a.max(b)) as i16;
                    }
                    if (value / 3).abs() > peak.abs() {
                        peak = value / 3;
                    }
                }
                jitter += usize::from(
                    (0..3).any(|c| rgb[i * 3 + c].abs_diff(self.previous[i * 3 + c]) >= 24),
                );
                self.score[i] = peak;
            }
        }
        let moving = jitter * 4 > w * h;
        let mut hist = [0usize; 256];
        if moving {
            hist[0] = w * h - (w - 10) * (h - 10);
        }
        for y in 5..h - 5 {
            for x in 5..w - 5 {
                let i = y * w + x;
                let p = &mut self.score[i];
                if moving {
                    let delta = (0..3)
                        .map(|c| rgb[i * 3 + c].abs_diff(self.previous[i * 3 + c]))
                        .max()
                        .unwrap() as i16;
                    *p = p.signum() * (p.abs() - delta * 2).max(0);
                }
                hist[p.unsigned_abs() as usize] += 1;
            }
        }
        let mut sum = 0;
        let size = hist.iter().sum::<usize>();
        let median = hist
            .iter()
            .position(|v| {
                sum += v;
                sum * 2 >= size
            })
            .unwrap();
        let threshold = otsu(&hist).max(10).max(median * 3);
        let (mut pos, mut neg) = (0, 0);
        for (i, out) in mask.iter_mut().enumerate() {
            let x = if self.score[i].unsigned_abs() as usize >= threshold {
                self.score[i].signum() as i8
            } else {
                0
            };
            let y = self.last[i];
            let z = self.older[i];
            let s = if x == y || x == z {
                x
            } else if y == z {
                y
            } else {
                0
            };
            // 中间一帧被遮挡时不能用遮挡物的颜色作为笔画主色。
            if s != 0 && s != y {
                self.previous[i * 3..i * 3 + 3].copy_from_slice(&rgb[i * 3..i * 3 + 3]);
            }
            self.older[i] = y;
            self.last[i] = x;
            if s > 0 {
                pos += 1;
            } else if s < 0 {
                neg += 1;
            }
            *out = (s + 1) as u8;
        }
        let sign = if pos > neg { 2 } else { 0 };
        for p in mask.iter_mut() {
            *p = u8::from(*p == sign);
        }
        self.remove_noise(mask, w);
        let (ink, uniform) = dominant(&self.previous, mask);
        self.previous.copy_from_slice(rgb);
        self.history = (self.history + 1).min(2);
        (threshold, ink, uniform)
    }

    fn remove_noise(&mut self, mask: &mut [u8], w: usize) {
        self.visited.fill(false);
        let mut kept = 0;
        for i in 0..mask.len() {
            if mask[i] == 0 || self.visited[i] {
                continue;
            }
            let queue = &mut self.queue;
            queue.clear();
            queue.push(i);
            self.visited[i] = true;
            let mut next = 0;
            let (mut top, mut bottom) = (i / w, i / w);
            // 评分始终留出五像素空边，候选点的八邻域均在画布内。
            while next < queue.len() {
                let k = queue[next];
                next += 1;
                top = top.min(k / w);
                bottom = bottom.max(k / w);
                for j in [
                    k - 1,
                    k + 1,
                    k - w,
                    k + w,
                    k - w - 1,
                    k - w + 1,
                    k + w - 1,
                    k + w + 1,
                ] {
                    if !self.visited[j] && mask[j] != 0 {
                        self.visited[j] = true;
                        queue.push(j);
                    }
                }
            }
            if queue.len() < 12 || bottom - top < 3 {
                for &k in queue.iter() {
                    mask[k] = 0;
                }
            } else {
                kept += queue.len();
            }
        }
        if kept < 32 {
            mask.fill(0);
        }
    }

    pub(super) fn compare(
        &mut self,
        w: usize,
        mask: &[u8],
        baseline: &[u8],
        same_ink: bool,
    ) -> Reason {
        self.cells.fill(0);
        let (mut total, mut diff) = (0usize, 0usize);
        let cols = w.div_ceil(32);
        for (i, (&a, &b)) in mask.iter().zip(baseline).enumerate() {
            total += (a + b) as usize;
            if a == b {
                continue;
            }
            let other = if a != 0 { baseline } else { mask };
            if [i - 1, i + 1, i - w, i + w].iter().all(|&k| other[k] == 0) {
                diff += 1;
                self.cells[i / w / 32 * cols + i % w / 32] += 1;
            }
        }
        let local = *self.cells.iter().max().unwrap();
        if diff * 100 > total * 35 {
            Reason::Shape
        } else if same_ink && local >= 24 && diff * 100 < total * 10 && local * 3 >= diff {
            Reason::Detail
        } else {
            Reason::Unchanged
        }
    }
}
