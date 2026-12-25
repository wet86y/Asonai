//! SpeakerSegment（声纹录音段）：只接受同一采集代次的连续原生处理帧。
use crate::device_worker::WorkerCaptureFrame;

pub struct SpeakerSegment {
    pub pcm: Vec<u8>, // pcm（已经原生处理的小端单声道采样）。
    pub raw_sum_squares: u64, // raw_sum_squares（处理前样本平方和）。
    pub raw_clipped_samples: u64, // raw_clipped_samples（处理前削波样本数）。
    pub voiced_ranges: Vec<(u64,u64)>, // voiced_ranges（原生人声区间，不重复前处理）。
    pub speech_samples: u64, // speech_samples（原生检测到人声的采样数）。
    generation: u64, // generation（原采集代次）。
    next: Option<(u64, u64)>, // next（下一帧的序号与采样起点）。
}

impl SpeakerSegment {
    pub fn new(generation: u64) -> Self {
        Self { pcm:Vec::with_capacity(320_000),raw_sum_squares:0,raw_clipped_samples:0,speech_samples:0,voiced_ranges:Vec::new(),generation,next:None }
    }
    pub fn samples(&self) -> u64 { self.pcm.len() as u64 / 2 }
    pub fn push(&mut self, frame: &WorkerCaptureFrame) -> Result<(), String> {
        if frame.capture_generation != self.generation || frame.pcm.len() != 640
            || self.next.is_none() && (frame.sequence != 0 || frame.start_sample != 0)
            || frame.discontinuity_before || self.next.is_some_and(|next| next != (frame.sequence,frame.start_sample)) {
            return Err("录音采样不连续或原代次失效，请重新录制".into());
        }
        if self.samples() + 320 > 160_000 { return Err("录音超过 10 秒上限".into()); }
        if frame.audio_processing.state != "ready" || frame.audio_processing.near_end_voice.is_none() {
            return Err("原生音频前处理或人声检测未就绪".into());
        }
        if frame.raw_clipped_samples > 320 || frame.raw_sum_squares > 320 * 32768u64.pow(2) {
            return Err("处理前电平统计无效".into());
        }
        self.next = Some((frame.sequence+1,frame.start_sample+320));
        self.raw_sum_squares += frame.raw_sum_squares;
        self.raw_clipped_samples += frame.raw_clipped_samples;
        if frame.audio_processing.near_end_voice == Some(true) {
            let start = self.samples();
            if let Some(last) = self.voiced_ranges.last_mut().filter(|last| last.1 == start) { last.1 += 320; }
            else { self.voiced_ranges.push((start,start+320)); }
            self.speech_samples += 320;
        }
        self.pcm.extend_from_slice(&frame.pcm);
        Ok(())
    }
    pub fn validate(&self) -> Result<(), String> {
        if !(80_000..=160_000).contains(&self.samples()) { return Err("实际录音必须为 5 至 10 秒，请重新录制".into()); }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_worker::ProcessingEvidence;
    fn frame(sequence:u64) -> WorkerCaptureFrame {
        WorkerCaptureFrame {capture_generation:7,sequence,start_sample:sequence*320,device_time_us:sequence*20_000+1,
            discontinuity_before:false,pcm:vec![1;640],budget:None,raw_sum_squares:320*100,raw_clipped_samples:2,
            audio_processing:ProcessingEvidence {state:"ready".into(),near_end_voice:Some(true),
                protected_interruption_available:true,reverse_generation:3,error:None}}
    }
    #[test]
    fn continuous_samples_and_raw_metrics_cover_exactly_the_returned_audio() {
        let mut segment=SpeakerSegment::new(7);
        for n in 0..250 {segment.push(&frame(n)).unwrap();}
        segment.validate().unwrap();
        assert_eq!(segment.pcm.len(),160_000);
        assert_eq!((segment.raw_sum_squares,segment.raw_clipped_samples,segment.speech_samples),(8_000_000,500,80_000));
    }
    #[test]
    fn dropped_reordered_restarted_or_unprocessed_frames_require_rerecording() {
        for mut second in [frame(2),frame(0),frame(1),frame(1)] {
            let mut segment=SpeakerSegment::new(7); segment.push(&frame(0)).unwrap();
            if second.sequence==1 {second.capture_generation=8;}
            assert!(segment.push(&second).is_err());assert_eq!(segment.samples(),320);
        }
        let mut segment=SpeakerSegment::new(7);let mut first=frame(0);first.audio_processing.state="degraded".into();
        assert!(segment.push(&first).is_err());assert!(segment.pcm.is_empty());
    }
    #[test]
    fn bounds_use_real_samples_and_never_fill_a_gap_with_silence() {
        let mut segment=SpeakerSegment::new(7);
        for n in 0..249 {segment.push(&frame(n)).unwrap();}
        assert!(segment.validate().is_err());
        let mut gap=frame(249);gap.discontinuity_before=true;assert!(segment.push(&gap).is_err());
        assert_eq!(segment.samples(),79_680);
        for n in 249..500 {segment.push(&frame(n)).unwrap();}
        segment.validate().unwrap();assert!(segment.push(&frame(500)).is_err());
    }
}
