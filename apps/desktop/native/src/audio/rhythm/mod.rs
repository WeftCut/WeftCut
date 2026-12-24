//! Rhythm analysis of a music recording for bar-line editing: tempo and its
//! metrical levels, a beat grid, bar lines with the downbeat, and ranked
//! seamless joins. Pure DSP over mono 48 kHz PCM; no model, no I/O. The MCP
//! tool around it is `mcp::rhythm_analysis`; method and sources: ADR 0203.

mod beats;
mod features;
mod fft;
mod meter;

pub(crate) use beats::{Level, FPS};
pub(crate) use features::{Extractor, HOP, SAMPLE_RATE};

/// Below this mean level the range is silence and nothing is tracked.
const SILENCE_DB: f64 = -70.0;
/// Pulse clarity maps linearly onto 0..1 between these: white noise stays
/// under the floor, a steady ensemble passes the top.
const CLARITY_RANGE: (f64, f64) = (0.1, 0.4);
/// Under this beat confidence the music is reported as rhythmically free.
const FREE_BELOW: f64 = 0.3;
/// Under this share of steady 8 s windows the tempo is reported as drifting.
const DRIFTING_BELOW: f64 = 0.6;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RhythmKind {
    /// One tempo holds; the grid can be trusted where bar confidence is high.
    Steady,
    /// A pulse is found but the tempo moves (rubato, ritardando, a change).
    Drifting,
    /// No pulse to rely on: free time, speech, ambience or noise. Beats are
    /// guesses; no bars or joins are offered.
    Free,
    Silent,
}

pub(crate) struct Options {
    pub beats_per_bar: Option<usize>,
    pub tempo_hint_bpm: Option<f64>,
    pub max_joins: usize,
}

pub(crate) struct Rhythm {
    pub kind: RhythmKind,
    pub confidence: f64,
    pub tempo: Option<TempoReport>,
    /// F-measure between the beats tracked on two independent onset
    /// features (Zapata et al.'s committee agreement, with two members).
    pub agreement: f64,
    pub beats: Vec<usize>,
    pub meter: Option<meter::Meter>,
    pub bars: Vec<meter::Bar>,
    pub joins: Vec<meter::Join>,
    pub join_count: usize,
}

pub(crate) struct TempoReport {
    pub period_frames: f64,
    pub clarity: f64,
    pub stability: f64,
    pub levels: Vec<Level>,
}

pub(crate) fn analyze(f: &features::Features, opts: &Options) -> Rhythm {
    let mut out = Rhythm {
        kind: RhythmKind::Silent,
        confidence: 0.0,
        tempo: None,
        agreement: 0.0,
        beats: Vec::new(),
        meter: None,
        bars: Vec::new(),
        joins: Vec::new(),
        join_count: 0,
    };
    let mean_energy =
        f.hop_energy.iter().map(|e| *e as f64).sum::<f64>() / f.hop_energy.len().max(1) as f64;
    if 10.0 * mean_energy.max(1e-12).log10() < SILENCE_DB {
        return out;
    }
    out.kind = RhythmKind::Free;
    let (onset, low) = features::normalize_pair(&f.onset, &f.onset_low);
    let Some(tempo) = beats::estimate_tempo(&onset, opts.tempo_hint_bpm) else {
        return out;
    };
    let grid = beats::track(&onset, &tempo, beats::TIGHTNESS);
    let check = beats::track(
        &features::normalize_envelope(&f.energy_rise),
        &tempo,
        beats::TIGHTNESS,
    );
    out.agreement = beats::f_measure(&grid, &check);
    let pulse =
        ((tempo.clarity - CLARITY_RANGE.0) / (CLARITY_RANGE.1 - CLARITY_RANGE.0)).clamp(0.0, 1.0);
    let beat_confidence = pulse * out.agreement;
    out.kind = if beat_confidence < FREE_BELOW || grid.len() < 4 {
        RhythmKind::Free
    } else if tempo.stability < DRIFTING_BELOW {
        RhythmKind::Drifting
    } else {
        RhythmKind::Steady
    };
    let bc = meter::beat_chroma(
        &grid,
        &f.chroma,
        features::CHROMA_STEP,
        features::CHROMA_HALF_WINDOW,
    );
    // Bars on a grid nobody can trust would be a confident wrong answer.
    if out.kind != RhythmKind::Free {
        out.meter = meter::choose_meter(&grid, &bc, &onset, &low, opts.beats_per_bar);
    }
    // An unclear downbeat or a moving tempo can at most halve it: the beats
    // are still usable where the bars are not.
    out.confidence = beat_confidence
        * (0.5 + 0.5 * out.meter.as_ref().map_or(0.0, |m| m.confidence))
        * (0.5 + 0.5 * tempo.stability);
    if let Some(m) = &out.meter {
        let confirmed = beats::matches(&grid, &check);
        out.bars = meter::bars(&grid, m, &confirmed, &f.hop_energy);
        let (joins, count) = meter::joins(&out.bars, &bc, m.beats_per_bar, opts.max_joins);
        out.joins = joins;
        out.join_count = count;
    }
    out.beats = grid;
    out.tempo = Some(TempoReport {
        period_frames: tempo.period_frames,
        clarity: tempo.clarity,
        stability: tempo.stability,
        levels: tempo.levels,
    });
    out
}

#[cfg(test)]
pub(crate) fn analyze_samples(mono: &[f32], opts: &Options) -> Rhythm {
    let mut x = Extractor::new();
    for chunk in mono.chunks(SAMPLE_RATE) {
        x.push(chunk);
    }
    analyze(&x.finish(), opts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::PI;

    const SR: f64 = SAMPLE_RATE as f64;

    fn opts() -> Options {
        Options {
            beats_per_bar: None,
            tempo_hint_bpm: None,
            max_joins: 10,
        }
    }

    fn secs(frame: usize) -> f64 {
        frame as f64 / FPS
    }

    /// Adds a decaying tone burst of `partials` (Hz, amplitude) at `at` s.
    fn burst(out: &mut [f32], at: f64, len: f64, partials: &[(f64, f64)]) {
        let start = (at * SR) as usize;
        let n = ((len * SR) as usize).min(out.len().saturating_sub(start));
        for i in 0..n {
            let t = i as f64 / SR;
            let env = (-t / (len / 4.0)).exp() * (1.0 - (-t / 0.002).exp());
            let v: f64 = partials
                .iter()
                .map(|(f, a)| a * (2.0 * PI * f * t).sin())
                .sum();
            out[start + i] += (env * v) as f32;
        }
    }

    fn click_track(bpm: f64, offset: f64, seconds: f64) -> Vec<f32> {
        let mut out = vec![0.0; (seconds * SR) as usize];
        let period = 60.0 / bpm;
        let mut k = 0;
        while offset + k as f64 * period < seconds - 0.1 {
            let downbeat = k % 4 == 0;
            let partials: &[(f64, f64)] = if downbeat {
                &[(1568.0, 0.5), (3136.0, 0.15)]
            } else {
                &[(1046.5, 0.25), (2093.0, 0.08)]
            };
            burst(&mut out, offset + k as f64 * period, 0.08, partials);
            k += 1;
        }
        out
    }

    fn midi_hz(m: i32) -> f64 {
        440.0 * 2f64.powf((m - 69) as f64 / 12.0)
    }

    /// One major triad per bar, voiced in two octaves with a bass note, struck
    /// on every beat at 120 BPM in 4/4.
    fn chords(roots: &[i32], offset: f64) -> Vec<f32> {
        let beat = 0.5;
        let seconds = offset + roots.len() as f64 * 4.0 * beat + 1.0;
        let mut out = vec![0.0; (seconds * SR) as usize];
        for (bar, root) in roots.iter().enumerate() {
            for b in 0..4 {
                let at = offset + (bar * 4 + b) as f64 * beat;
                let mut partials: Vec<(f64, f64)> = [0, 4, 7, 12]
                    .iter()
                    .map(|i| (midi_hz(60 + root + i), 0.08))
                    .collect();
                if b == 0 {
                    partials.push((midi_hz(36 + root), 0.25));
                    partials.push((midi_hz(48 + root), 0.15));
                }
                burst(&mut out, at, beat * 0.95, &partials);
            }
        }
        out
    }

    #[test]
    fn a_click_track_gives_its_tempo_beats_and_downbeats() {
        let (bpm, offset) = (120.0, 0.37);
        let r = analyze_samples(&click_track(bpm, offset, 32.0), &opts());
        let tempo = r.tempo.as_ref().unwrap();
        let found = 60.0 * FPS / tempo.period_frames;
        // An octave error is acceptable only as the reported beat level's
        // neighbour; at 120 BPM the prior's own centre, there is none.
        assert!((found - bpm).abs() <= bpm * 0.04, "tempo {found}");
        let truth: Vec<usize> = (0..)
            .map(|k| ((offset + k as f64 * 0.5) * FPS).round() as usize)
            .take_while(|&t| secs(t) < 31.9)
            .collect();
        let f = beats::f_measure(&truth, &r.beats);
        assert!(f >= 0.9, "beat F-measure {f}");
        let m = r.meter.as_ref().unwrap();
        assert_eq!(m.beats_per_bar, 4);
        assert!(!r.bars.is_empty());
        for bar in &r.bars {
            let phase = (secs(bar.start) - offset).rem_euclid(2.0);
            assert!(
                phase.min(2.0 - phase) <= 0.07,
                "bar at {} s",
                secs(bar.start)
            );
        }
        assert_eq!(r.kind, RhythmKind::Steady);
        assert!(r.confidence > 0.5, "confidence {}", r.confidence);
    }

    #[test]
    fn a_planted_repeat_is_the_top_join() {
        // Twelve distinct triads; bars 7 and 8 repeat bars 2 and 3, so "end
        // of bar 2 → bar 8" and "end of bar 7 → bar 3" (0-based) are
        // seamless and nothing else is.
        let mut roots = vec![0, 2, 4, 6, 8, 10, 1, 3, 5, 7, 9, 11];
        roots[7] = roots[2];
        roots[8] = roots[3];
        let offset = 0.25;
        let r = analyze_samples(&chords(&roots, offset), &opts());
        let m = r.meter.as_ref().unwrap();
        assert_eq!(m.beats_per_bar, 4);
        let first = secs(r.bars[0].start) - offset;
        assert!(first.rem_euclid(2.0).min(2.0 - first.rem_euclid(2.0)) <= 0.07);
        // Bars are indexed from the first downbeat the tracker kept.
        let bar0 = (first / 2.0).round() as usize;
        let top = &r.joins[0];
        let planted = [(2, 8), (7, 3)];
        assert!(
            planted.contains(&(top.from + bar0, top.to + bar0)),
            "top join {} → {}",
            top.from + bar0,
            top.to + bar0
        );
        assert!(r
            .joins
            .iter()
            .all(|j| (j.to as i64 - j.from as i64 - 1).abs() >= meter::MIN_JUMP_BARS));
    }

    #[test]
    fn silence_is_silent_and_noise_is_not_confident() {
        let silent = analyze_samples(&vec![0.0; SAMPLE_RATE * 20], &opts());
        assert_eq!(silent.kind, RhythmKind::Silent);
        assert_eq!(silent.confidence, 0.0);
        assert!(silent.bars.is_empty() && silent.beats.is_empty());

        let mut state = 0x2545_f491_u32;
        let noise: Vec<f32> = (0..SAMPLE_RATE * 30)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                (state as f32 / u32::MAX as f32 - 0.5) * 0.5
            })
            .collect();
        let r = analyze_samples(&noise, &opts());
        assert_eq!(r.kind, RhythmKind::Free);
        assert!(
            r.confidence < FREE_BELOW,
            "noise confidence {}",
            r.confidence
        );
        assert!(
            r.bars.is_empty() && r.joins.is_empty(),
            "no bars on a grid without a pulse"
        );
    }

    #[test]
    fn a_given_grouping_is_kept() {
        let mut o = opts();
        o.beats_per_bar = Some(3);
        let r = analyze_samples(&click_track(120.0, 0.37, 20.0), &o);
        assert_eq!(r.meter.as_ref().unwrap().beats_per_bar, 3);
        assert!(
            r.bars
                .windows(2)
                .all(|w| w[1].first_beat - w[0].first_beat == 3),
            "a steady click needs no irregular bar"
        );
    }
}
