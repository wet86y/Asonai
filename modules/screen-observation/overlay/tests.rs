use super::*;

fn rectangle(
    width: usize,
    height: usize,
    x: usize,
    y: usize,
    w: usize,
    h: usize,
    color: [u8; 3],
) -> Vec<u8> {
    let mut rgb = vec![32; width * height * 3];
    for row in y..y + h {
        for col in x..x + w {
            let pos = (row * width + col) * 3;
            rgb[pos..pos + 3].copy_from_slice(&color);
        }
    }
    rgb
}

#[test]
fn reject_invalid_geometry_before_allocation() {
    for &(w, h) in &[(0, 0), (usize::MAX, 2), (1280, 721), (3, 0)] {
        assert!(OverlayFilter::new(w, h).is_err());
        assert!(OverlayFilter::for_panel(w, h).is_err());
        assert!(AnchorMap::new(w, h).is_err());
    }
    assert!(AutoFilter::new(1280, 720).is_ok());
    assert!(AutoFilter::new(1280, 721).is_err());
    assert!(OverlayFilter::new(11, 100).is_err());
    assert!(AnchorMap::new(1, 1).is_err());
}

#[test]
fn panel_detects_shape_color_and_disappearance_without_repeating() {
    let mut panel = OverlayFilter::for_panel(50, 24).unwrap();
    let blank = vec![30; 50 * 24 * 3];
    let red = rectangle(50, 24, 4, 8, 20, 5, [217, 14, 20]);
    let green = rectangle(50, 24, 4, 8, 20, 5, [23, 190, 10]);
    let shorter = rectangle(50, 24, 4, 8, 17, 5, [23, 190, 10]);
    assert_eq!(panel.push(&blank).unwrap().reason, Reason::Baseline);
    let a = panel.push(&red).unwrap();
    assert_eq!(a.reason, Reason::Shape);
    assert_eq!(a.mask.iter().filter(|&&v| v == 1).count(), 100);
    assert_eq!(panel.push(&green).unwrap().reason, Reason::Color);
    assert_eq!(panel.push(&shorter).unwrap().reason, Reason::Shape);
    for _ in 0..200 {
        assert!(!panel.push(&shorter).unwrap().changed);
    }
    assert!(panel.push(&blank).unwrap().changed);
    assert!(!panel.push(&blank).unwrap().changed);
}

#[test]
fn panel_isolates_targets_and_drops_no_state_on_invalid_input() {
    let mut left = OverlayFilter::for_panel(24, 16).unwrap();
    let mut right = OverlayFilter::for_panel(24, 16).unwrap();
    let a = rectangle(24, 16, 0, 4, 5, 8, [240, 12, 9]);
    let b = rectangle(24, 16, 19, 4, 5, 8, [240, 12, 9]);
    left.push(&a).unwrap();
    right.push(&b).unwrap();
    assert!(left.push(&b[..b.len() - 1]).is_err());
    assert!(left.push(&b).unwrap().changed);
    assert!(!right.push(&b).unwrap().changed);
    left.reset();
    assert_eq!(left.push(&a).unwrap().reason, Reason::Baseline);
    assert!(right.push(&a).unwrap().changed);
}

#[test]
fn translation_is_joint_bounded_and_does_not_walk_the_reference() {
    let mut panel = OverlayFilter::for_panel(32, 24).unwrap();
    let dot = |x, y| rectangle(32, 24, x, y, 6, 8, [255, 0, 0]);
    panel.push(&dot(12, 8)).unwrap();
    for dx in 11..=13 {
        for dy in 7..=9 {
            assert!(!panel.push(&dot(dx, dy)).unwrap().changed);
        }
    }
    assert!(panel.push(&dot(14, 8)).unwrap().changed);
    let mut pair = dot(14, 8);
    pair[0..12].copy_from_slice(&[255, 0, 0].repeat(4));
    assert!(panel.push(&pair).unwrap().changed);
    let mut strip = OverlayFilter::for_panel(1, 10).unwrap();
    strip
        .push(&rectangle(1, 10, 0, 0, 1, 4, [255, 0, 0]))
        .unwrap();
    assert!(
        strip
            .push(&rectangle(1, 10, 0, 6, 1, 4, [255, 0, 0]))
            .unwrap()
            .changed
    );
}

#[test]
fn one_frame_occlusion_does_not_recolor_a_stable_stroke() {
    let mut filter = OverlayFilter::new(96, 40).unwrap();
    let a = rectangle(96, 40, 15, 7, 3, 24, [255; 3]);
    let blank = vec![32; 96 * 40 * 3];
    for pixels in [&a, &a, &a, &blank, &a, &a] {
        assert!(!filter.push(pixels).unwrap().changed);
    }
}

#[test]
fn panel_does_not_claim_grayscale_content() {
    let mut panel = OverlayFilter::for_panel(40, 18).unwrap();
    let a = rectangle(40, 18, 2, 4, 4, 10, [255; 3]);
    let b = rectangle(40, 18, 18, 4, 4, 10, [255; 3]);
    panel.push(&a).unwrap();
    let obs = panel.push(&b).unwrap();
    assert!(!obs.changed);
    assert_eq!(obs.mask.iter().sum::<u8>(), 0);
}

#[test]
fn strokes_preserve_a_two_frame_transition_and_reset_votes() {
    let mut filter = OverlayFilter::new(96, 40).unwrap();
    let a = rectangle(96, 40, 15, 7, 3, 24, [255; 3]);
    let b = rectangle(96, 40, 57, 7, 3, 24, [255; 3]);
    assert_eq!(filter.push(&a).unwrap().reason, Reason::Baseline);
    let r = filter.push(&a).unwrap();
    assert_eq!(r.reason, Reason::Baseline);
    assert!(r.mask.contains(&1));
    assert!(r.threshold > 0);
    assert!(!filter.push(&a).unwrap().changed);
    assert!(!filter.push(&b).unwrap().changed);
    assert_eq!(filter.push(&b).unwrap().reason, Reason::Shape);
    assert!(!filter.push(&b).unwrap().changed);
    filter.reset();
    assert!(!filter.push(&a).unwrap().mask.contains(&1));
    assert_eq!(filter.push(&a).unwrap().reason, Reason::Baseline);
}

#[test]
fn anchor_map_requires_history_and_suppresses_vanished_edges() {
    let mut anchors = AnchorMap::new(32, 24).unwrap();
    let a = rectangle(32, 24, 4, 4, 20, 10, [255; 3]);
    for _ in 0..7 {
        assert!(!anchors.push(&a).unwrap().contains(&1));
    }
    assert!(anchors.push(&a[..100]).is_err());
    let mask = anchors.push(&a).unwrap();
    assert!(mask.contains(&1));
    assert_eq!(mask[10 * 32 + 10], 0);
    assert!(!anchors.push(&vec![0; 32 * 24 * 3]).unwrap().contains(&1));
    anchors.reset();
    assert!(!anchors.push(&a).unwrap().contains(&1));
}

#[test]
fn irregular_sizes_and_noise_do_not_cross_rows_or_panic() {
    for (w, h) in [(12, 12), (17, 19), (63, 30), (129, 33)] {
        let mut detector = OverlayFilter::new(w, h).unwrap();
        let mut rgb = vec![0; w * h * 3];
        let mut seed = 13u32;
        for _ in 0..31 {
            for p in &mut rgb {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                *p = (seed >> 24) as u8;
            }
            let m = detector.push(&rgb).unwrap().mask;
            assert_eq!(m.len(), w * h);
            assert!(m.iter().all(|&v| v <= 1));
        }
    }
}


#[test]
fn automatic_filter_retains_repeated_uniform_colored_status_transitions() {
    let (width,height) = (160,120);
    let mut filter = super::AutoFilter::new(width,height).unwrap();
    let first = [170,34,34].repeat(width*height);
    let second = [221,68,51].repeat(width*height);
    let third = [187,51,68].repeat(width*height);
    for pixels in [&first,&second,&third,&first,&second,&third] {
        let result = filter.push(pixels).unwrap();
        assert!(result.changed);
        assert_eq!(result.method,"local");
        assert!(!filter.push(pixels).unwrap().changed);
    }
}

#[test]
fn changing_small_indicators_survive_a_fixed_dominant_color_and_motion() {
    for swap in [false, true] {
        let mut filter = AutoFilter::new(88, 36).unwrap();
        let mut extra = 0;
        for step in 0..60 {
            let mut rgb = rectangle(88,36,44,10,32,16,[0,0,220]);
            let red = step == 20 || (30..45).contains(&step);
            for y in 10..14 {
                for x in 8..12 {
                    let p = (y * 88 + x) * 3;
                    rgb[p..p+3].copy_from_slice(if red { &[255,0,0] } else { &[0,255,0] });
                    if swap {
                        rgb[p+48..p+51].copy_from_slice(if red { &[0,255,0] } else { &[255,0,0] });
                    }
                }
            }
            let p = 28 * 88 * 3 + 50*3;
            rgb[p..p+36].fill(if step%2 == 0 {60} else {160});
            let keep = filter.push(&rgb).unwrap().changed;
            if matches!(step, 0|20|21|30|45) { assert!(keep,"第 {step} 帧的灯态丢失"); }
            else if keep { extra += 1; }
        }
        assert!(extra <= 2, "持续闪烁的背景不应淹没灯态变化");
    }
}

#[test]
fn consecutive_small_light_transitions_keep_the_final_state() {
    let mut filter = AutoFilter::new(64,36).unwrap();
    for (index,color) in [[0,255,0],[255,0,0],[0,255,0],[255,0,0],[255,0,0]].into_iter().enumerate() {
        let frame = rectangle(64,36,8,10,4,4,color);
        assert_eq!(filter.push(&frame).unwrap().changed, index < 4);
    }
}

#[test]
fn moving_patch_does_not_mask_an_independent_flash_or_final_position() {
    let mut filter = AutoFilter::new(128,64).unwrap();
    let mut extras = 0;
    for step in 0..26 {
        let mut frame = rectangle(128,64,step.min(24)*4,5,12,12,[246;3]);
        if step == 12 {
            for y in 36..40 { frame[(y*128+16)*3..(y*128+20)*3].fill(255); }
        }
        let keep = filter.push(&frame).unwrap().changed;
        if matches!(step,0|12|13|25) { assert!(keep,"第 {step} 帧未保留"); }
        else if keep { extras += 1; }
    }
    assert!(extras <= 4);
}

#[test]
fn edge_jitter_is_symmetric_but_isolated_lines_are_evidence() {
    for background in [0,255] {
        for existing in [false,true] {
            let mut filter=AutoFilter::new(64,36).unwrap();
            for (step,extra) in [false,true,false].into_iter().enumerate() {
                let mut frame=vec![background;64*36*3];
                for y in 10..24 {
                    let i=(y*64+15)*3;
                    if existing { frame[i-9..i].fill(255-background); }
                    if extra { frame[i..i+3].fill(255-background); }
                }
                let changed = filter.push(&frame).unwrap().changed;
                assert_eq!(changed,step == 0 || !existing);
            }
        }
    }
}
