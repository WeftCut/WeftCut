//! Tempo from an autocorrelation tempogram with a log-normal prior, and beats
//! from Ellis's dynamic-programming tracker, both on the 100 frames/s onset
//! envelope. Method and parameter choices: ADR 0203.

pub(crate) const FPS: f64 = 100.0;
/// Tempo windows: 8 s Hann windows every second, averaged (librosa's
/// `ac_size = 8`), so a tempo that drifts still gives one clear peak.
const WINDOW: usize = 800;
const WINDOW_HOP: usize = 100;
/// The beat level is chosen between 30 and 400 BPM; slower and faster
/// levels are still reported as metrical levels.
const MIN_BPM: f64 = 30.0;
const MAX_BPM: f64 = 400.0;
/// The level search reaches four beats of a 60 BPM pulse.
const MAX_LAG: usize = 400;
/// librosa's tempo prior: log-normal around 120 BPM, one octave wide.
const PRIOR_BPM: f64 = 120.0;
const PRIOR_OCTAVES: f64 = 1.0;
/// With `tempo_hint_bpm` the prior narrows to a quarter octave: it picks the
/// metrical level nearest the hint, not a tempo the music does not have.
const HINT_OCTAVES: f64 = 0.25;
/// A window counts as steady when it shows a pulse (`LOCAL_PEAK`) within
/// 8 % of the global period: MIREX's 4 % tempo band, doubled for 8 s
/// windows. Another metrical level winning a window is not instability.
const STEADY_TOLERANCE: f64 = 0.08;
const LOCAL_PEAK: f64 = 0.1;
/// The per-window period the tracker follows may drift this far from the
/// global period, which covers a ritardando without letting the tracker
/// switch metrical level.
const LOCAL_RANGE: (f64, f64) = (0.8, 1.25);
/// Ellis's transition weight on `(ln(interval / period))²`, at librosa's
/// default: with the Gaussian-smoothed, unit-deviation envelope below, a
/// 10 % early or late beat costs about one onset of average strength.
pub(crate) const TIGHTNESS: f64 = 100.0;
/// mir_eval's beat F-measure window, ±70 ms.
pub(crate) const MATCH_FRAMES: i64 = 7;

pub(crate) struct Level {
    /// Pulses of this level per tracked beat: 2 is twice as fast, 0.5 half.
    pub per_beat: f64,
    pub period_frames: f64,
    pub salience: f64,
}

pub(crate) struct Tempo {
    pub period_frames: f64,
    /// Unbiased autocorrelation at the beat period, 0..1: Lartillot's pulse
    /// clarity. Near 0 for noise or free time.
    pub clarity: f64,
    /// Share of the 8 s windows that keep the global tempo.
    pub stability: f64,
    pub levels: Vec<Level>,
    /// The beat period to expect at each frame.
    pub local_period: Vec<f64>,
}

fn bpm_of(lag: f64) -> f64 {
    60.0 * FPS / lag
}

fn prior(lag: f64, centre_bpm: f64, octaves: f64) -> f64 {
    let x = (bpm_of(lag) / centre_bpm).log2() / octaves;
    (-0.5 * x * x).exp()
}

/// Autocorrelation of one zero-mean Hann-windowed stretch, divided by the
/// window's own autocorrelation so a steady pulse scores the same at every
/// lag, and by lag 0 so a perfect pulse scores 1.
fn window_acf(seg: &[f32], max_lag: usize, window: &[f64], window_acf: &[f64]) -> Option<Vec<f64>> {
    let mean = seg.iter().map(|v| *v as f64).sum::<f64>() / seg.len() as f64;
    let x: Vec<f64> = seg
        .iter()
        .zip(window)
        .map(|(v, w)| (*v as f64 - mean) * w)
        .collect();
    let zero: f64 = x.iter().map(|v| v * v).sum();
    if zero < 1e-9 {
        return None;
    }
    Some(
        (0..=max_lag)
            .map(|lag| {
                let r: f64 = x[..x.len() - lag]
                    .iter()
                    .zip(&x[lag..])
                    .map(|(a, b)| a * b)
                    .sum();
                (r / zero) / (window_acf[lag] / window_acf[0]).max(0.05)
            })
            .collect(),
    )
}

fn peaks(acf: &[f64], lo: usize, hi: usize) -> Vec<usize> {
    (lo.max(1)..hi.min(acf.len() - 1))
        .filter(|&l| acf[l] > 0.0 && acf[l] >= acf[l - 1] && acf[l] > acf[l + 1])
        .collect()
}

fn parabolic(acf: &[f64], l: usize) -> f64 {
    if l == 0 || l + 1 >= acf.len() {
        return l as f64;
    }
    let (a, b, c) = (acf[l - 1], acf[l], acf[l + 1]);
    let d = a - 2.0 * b + c;
    if d.abs() < 1e-12 {
        l as f64
    } else {
        l as f64 + (0.5 * (a - c) / d).clamp(-0.5, 0.5)
    }
}

fn best_lag(acf: &[f64], lo: usize, hi: usize, centre: f64, octaves: f64) -> Option<usize> {
    peaks(acf, lo, hi).into_iter().max_by(|a, b| {
        (acf[*a] * prior(*a as f64, centre, octaves))
            .total_cmp(&(acf[*b] * prior(*b as f64, centre, octaves)))
    })
}

pub(crate) fn estimate_tempo(onset: &[f32], hint_bpm: Option<f64>) -> Option<Tempo> {
    let n = onset.len();
    let win = WINDOW.min(n);
    let max_lag = MAX_LAG.min(win / 2);
    let lo = (60.0 * FPS / MAX_BPM).floor() as usize;
    let hi = ((60.0 * FPS / MIN_BPM).ceil() as usize).min(max_lag);
    if hi <= lo + 2 {
        return None;
    }
    let window: Vec<f64> = (0..win)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * (i as f64 + 0.5) / win as f64).cos())
        .collect();
    let wacf: Vec<f64> = (0..=max_lag)
        .map(|l| {
            window[..win - l]
                .iter()
                .zip(&window[l..])
                .map(|(a, b)| a * b)
                .sum()
        })
        .collect();
    let starts: Vec<usize> = if n <= win {
        vec![0]
    } else {
        (0..=(n - win) / WINDOW_HOP)
            .map(|k| k * WINDOW_HOP)
            .collect()
    };
    let windows: Vec<(usize, Option<Vec<f64>>)> = starts
        .iter()
        .map(|&s| (s, window_acf(&onset[s..s + win], max_lag, &window, &wacf)))
        .collect();
    let voiced: Vec<&Vec<f64>> = windows.iter().filter_map(|(_, a)| a.as_ref()).collect();
    if voiced.is_empty() {
        return None;
    }
    let global: Vec<f64> = (0..=max_lag)
        .map(|l| voiced.iter().map(|a| a[l]).sum::<f64>() / voiced.len() as f64)
        .collect();
    let (centre, octaves) = match hint_bpm {
        Some(h) => (h, HINT_OCTAVES),
        None => (PRIOR_BPM, PRIOR_OCTAVES),
    };
    let beat = best_lag(&global, lo, hi + 1, centre, octaves)?;
    let period = parabolic(&global, beat);
    let clarity = global[beat].clamp(0.0, 1.0);

    let levels = [4.0, 3.0, 2.0, 1.0, 0.5, 1.0 / 3.0]
        .into_iter()
        .filter_map(|per_beat| {
            let lag = period / per_beat;
            let (a, b) = ((lag * 0.96).floor() as usize, (lag * 1.04).ceil() as usize);
            if a < 4 || b > max_lag {
                return None;
            }
            let l = (a..=b).max_by(|x, y| global[*x].total_cmp(&global[*y]))?;
            Some(Level {
                per_beat,
                period_frames: if per_beat == 1.0 {
                    period
                } else {
                    parabolic(&global, l)
                },
                salience: global[l].clamp(0.0, 1.0),
            })
        })
        .collect();

    // The period each window prefers near the global one; windows without a
    // clear local peak keep the global period.
    let (llo, lhi) = (
        (period * LOCAL_RANGE.0).floor() as usize,
        ((period * LOCAL_RANGE.1).ceil() as usize).min(max_lag - 1),
    );
    let local: Vec<(f64, Option<f64>)> = windows
        .iter()
        .map(|(s, acf)| {
            let p = acf.as_ref().and_then(|a| {
                let l = peaks(a, llo, lhi + 1)
                    .into_iter()
                    .max_by(|x, y| a[*x].total_cmp(&a[*y]))?;
                (a[l] > LOCAL_PEAK).then(|| parabolic(a, l))
            });
            (*s as f64 + win as f64 / 2.0, p)
        })
        .collect();
    let steady = local
        .iter()
        .filter(|(_, p)| p.is_some_and(|p| (p / period - 1.0).abs() <= STEADY_TOLERANCE))
        .count();
    let stability = steady as f64 / local.len() as f64;
    let mut anchors: Vec<(f64, f64)> = local
        .iter()
        .map(|(t, p)| (*t, p.unwrap_or(period)))
        .collect();
    let smoothed: Vec<f64> = (0..anchors.len())
        .map(|i| {
            let mut v: Vec<f64> = anchors[i.saturating_sub(2)..(i + 3).min(anchors.len())]
                .iter()
                .map(|a| a.1)
                .collect();
            v.sort_by(f64::total_cmp);
            v[v.len() / 2]
        })
        .collect();
    for (a, s) in anchors.iter_mut().zip(smoothed) {
        a.1 = s;
    }
    let local_period = (0..n)
        .map(|t| {
            let t = t as f64;
            let i = anchors.partition_point(|a| a.0 <= t);
            if i == 0 {
                anchors[0].1
            } else if i == anchors.len() {
                anchors[i - 1].1
            } else {
                let (a, b) = (anchors[i - 1], anchors[i]);
                a.1 + (b.1 - a.1) * (t - a.0) / (b.0 - a.0)
            }
        })
        .collect();
    Some(Tempo {
        period_frames: period,
        clarity,
        stability,
        levels,
        local_period,
    })
}

/// Ellis (2007) beat tracking by dynamic programming, in librosa's form:
/// the local score is the envelope smoothed by a Gaussian of a 32nd of the
/// period, each beat links to the best predecessor between half and twice
/// the expected period back, and the chain ends at the last strong peak of
/// the cumulative score. Weak beats at either end are trimmed.
pub(crate) fn track(onset: &[f32], tempo: &Tempo, tightness: f64) -> Vec<usize> {
    let n = onset.len();
    let p = tempo.period_frames;
    // Eight standard deviations each side; librosa's ±one period adds only
    // weights below 1e-13.
    let reach = (p / 4.0).ceil() as i64;
    let kernel: Vec<f64> = (-reach..=reach)
        .map(|k| {
            let x = k as f64 * 32.0 / p;
            (-0.5 * x * x).exp()
        })
        .collect();
    let local: Vec<f64> = (0..n as i64)
        .map(|t| {
            kernel
                .iter()
                .enumerate()
                .filter_map(|(j, w)| {
                    let i = t + reach - j as i64;
                    (0..n as i64)
                        .contains(&i)
                        .then(|| onset[i as usize] as f64 * w)
                })
                .sum()
        })
        .collect();
    let max = local.iter().cloned().fold(0.0, f64::max);
    if max <= 0.0 {
        return Vec::new();
    }
    let first = local.iter().position(|v| *v >= 0.01 * max).unwrap_or(0);
    let mut cum = vec![0.0; n];
    let mut back: Vec<Option<usize>> = vec![None; n];
    for t in 0..n {
        cum[t] = local[t];
        if t < first {
            continue;
        }
        let pt = tempo.local_period[t];
        let lo = (t as f64 - 2.0 * pt).round().max(first as f64) as i64;
        let hi = (t as f64 - pt / 2.0).round() as i64;
        let mut best: Option<(f64, usize)> = None;
        for tau in lo..=hi {
            if tau < 0 || tau as usize >= t {
                continue;
            }
            let tau = tau as usize;
            let penalty = ((t - tau) as f64 / pt).ln();
            let s = cum[tau] - tightness * penalty * penalty;
            if best.is_none_or(|(b, _)| s > b) {
                best = Some((s, tau));
            }
        }
        if let Some((s, tau)) = best {
            cum[t] += s;
            back[t] = Some(tau);
        }
    }
    // The last beat: the latest local maximum of the cumulative score that
    // reaches half the median of all its local maxima.
    let maxima: Vec<usize> = (1..n.saturating_sub(1))
        .filter(|&t| cum[t] > cum[t - 1] && cum[t] >= cum[t + 1])
        .collect();
    let Some(mut t) = (if maxima.is_empty() {
        None
    } else {
        let mut v: Vec<f64> = maxima.iter().map(|&t| cum[t]).collect();
        v.sort_by(f64::total_cmp);
        let threshold = 0.5 * v[v.len() / 2];
        maxima.iter().rev().find(|&&t| cum[t] >= threshold).copied()
    }) else {
        return Vec::new();
    };
    let mut beats = vec![t];
    while let Some(prev) = back[t] {
        beats.push(prev);
        t = prev;
    }
    beats.reverse();
    trim(&beats, &local)
}

fn trim(beats: &[usize], local: &[f64]) -> Vec<usize> {
    if beats.len() < 3 {
        return beats.to_vec();
    }
    let at: Vec<f64> = beats.iter().map(|&b| local[b]).collect();
    let smooth: Vec<f64> = (0..at.len())
        .map(|i| {
            let prev = if i > 0 { at[i - 1] } else { 0.0 };
            let next = at.get(i + 1).copied().unwrap_or(0.0);
            0.5 * prev + at[i] + 0.5 * next
        })
        .collect();
    let threshold = 0.5 * (smooth.iter().map(|v| v * v).sum::<f64>() / smooth.len() as f64).sqrt();
    let a = smooth.iter().position(|v| *v > threshold).unwrap_or(0);
    let b = smooth
        .iter()
        .rposition(|v| *v > threshold)
        .unwrap_or(beats.len() - 1);
    beats[a..=b].to_vec()
}

/// For each beat of `a`, whether `b` has a beat within ±70 ms, matching each
/// beat of `b` at most once.
pub(crate) fn matches(a: &[usize], b: &[usize]) -> Vec<bool> {
    let mut used = vec![false; b.len()];
    let mut j = 0;
    a.iter()
        .map(|&x| {
            while j < b.len() && (b[j] as i64) < x as i64 - MATCH_FRAMES {
                j += 1;
            }
            let hit = (j..b.len())
                .take_while(|&k| (b[k] as i64) <= x as i64 + MATCH_FRAMES)
                .filter(|&k| !used[k])
                .min_by_key(|&k| (b[k] as i64 - x as i64).abs());
            if let Some(k) = hit {
                used[k] = true;
            }
            hit.is_some()
        })
        .collect()
}

/// mir_eval's beat F-measure with its ±70 ms window.
pub(crate) fn f_measure(a: &[usize], b: &[usize]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let hits = matches(a, b).iter().filter(|h| **h).count();
    2.0 * hits as f64 / (a.len() + b.len()) as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A unit impulse every `period` frames from `offset`, slightly smeared.
    fn pulse(n: usize, period: f64, offset: f64) -> Vec<f32> {
        let mut v = vec![0.0; n];
        let mut t = offset;
        while (t as usize) < n {
            let i = t.round() as usize;
            if i < n {
                v[i] = 1.0;
            }
            if i + 1 < n {
                v[i + 1] = 0.4;
            }
            t += period;
        }
        v
    }

    #[test]
    fn the_prior_picks_the_level_near_120_and_a_hint_moves_it() {
        // A pulse at 240 BPM with every second pulse stronger: 120 is the
        // beat under the default prior, a 240 hint selects the fast level.
        let mut env = pulse(3000, 25.0, 10.0);
        for (i, v) in env.iter_mut().enumerate() {
            if (i as i64 - 10) % 50 == 0 {
                *v = 2.0;
            }
        }
        let t = estimate_tempo(&env, None).unwrap();
        assert!((bpm_of(t.period_frames) - 120.0).abs() < 120.0 * 0.04);
        assert!(t
            .levels
            .iter()
            .any(|l| l.per_beat == 2.0 && l.salience > 0.3));
        let fast = estimate_tempo(&env, Some(240.0)).unwrap();
        assert!((bpm_of(fast.period_frames) - 240.0).abs() < 240.0 * 0.04);
    }

    #[test]
    fn the_tracker_lands_on_every_pulse_and_nothing_between() {
        // A low floor between pulses, as a real envelope has: without the
        // transition cost every half period would be worth a beat too.
        let mut state = 7_u32;
        let env: Vec<f32> = pulse(2000, 47.0, 13.0)
            .into_iter()
            .map(|v| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                v + 0.05 * (state >> 8) as f32 / (1 << 24) as f32
            })
            .collect();
        let tempo = estimate_tempo(&env, None).unwrap();
        let beats = track(&env, &tempo, TIGHTNESS);
        let truth: Vec<usize> = (0..)
            .map(|k| 13 + 47 * k)
            .take_while(|&t| t < 2000)
            .collect();
        assert!(f_measure(&truth, &beats) > 0.95, "{beats:?}");
    }

    #[test]
    fn matching_is_one_to_one_inside_the_window() {
        assert_eq!(
            matches(&[100, 200, 300], &[105, 108, 290]),
            vec![true, false, false]
        );
        assert_eq!(matches(&[100, 106], &[103]), vec![true, false]);
        assert_eq!(f_measure(&[10, 20], &[]), 0.0);
    }
}
