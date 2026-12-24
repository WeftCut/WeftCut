//! Bars from beats: which beats group into a bar and where the downbeat
//! falls, then bar-to-bar similarity for seamless joins. Method: ADR 0203.

use super::beats::FPS;

/// Groupings tried when the caller gives none, in tracked beats.
const GROUPINGS: [usize; 7] = [2, 3, 4, 6, 8, 12, 16];
/// A bar lasts between these, in seconds, and the range holds at least
/// `MIN_BARS` of them for a grouping to be scored.
const BAR_SECONDS: (f64, f64) = (0.75, 8.0);
const MIN_BARS: usize = 4;
/// What a bar one beat longer or shorter than the grouping costs, in the
/// z-score units of the downbeat evidence: a little over two typical bar
/// lines' worth, so a one-off ambiguity does not move the grid but an
/// inserted beat, which shifts every later bar line, does.
const IRREGULAR_BAR_COST: f64 = 3.0;
/// A grouping gives way to a divisor (8 to 4, 4 to 2) when the lines that
/// divisor adds inside its bar rise above the other beats by at least this
/// share of the bar line's rise: then they are bar lines too, and the
/// grouping was a phrase. A half bar that repeats the first half's
/// figuration stays inside the bar.
const INNER_LINE_SHARE: f64 = 0.5;
/// The narrow harmonic-change scale, in seconds each side of a beat.
const NOVELTY_SECONDS: f64 = 0.6;
/// Deviation floors for the z-scores: harmonic change in cosine units, onset
/// strength in units of the envelope's own deviation.
const NOVELTY_MIN_SD: f64 = 0.05;
const ONSET_MIN_SD: f64 = 0.1;
/// Weights of the downbeat evidence per beat, in z-scores: harmonic change
/// across the beat first, then the onset strength on it and in the bass.
const W_HARMONY: f64 = 1.0;
const W_ACCENT: f64 = 0.5;
const W_BASS: f64 = 0.5;
/// The bass term needs low-band onsets of at least this share of the
/// broadband onset strength at the beats.
const BASS_PRESENT: f64 = 0.1;
/// Joins: a level jump of 40 dB costs a whole unit of similarity, so a 6 dB
/// step costs 0.15.
const LEVEL_COST_DB: f64 = 40.0;
/// A join must skip or repeat at least this many bars; shorter jumps are a
/// bar's normal neighbour or a stutter.
pub(crate) const MIN_JUMP_BARS: i64 = 2;
/// Joins kept per returned join while scanning, so neighbourhood suppression
/// still has enough to choose from.
const JOIN_POOL: usize = 16;

pub(crate) struct Meter {
    pub beats_per_bar: usize,
    /// Beat indices of the bar lines.
    pub lines: Vec<usize>,
    /// tanh of the margin between the best and second-best phase, 0..1.
    pub confidence: f64,
    /// Scored groupings, best first: `(beats_per_bar, contrast)`.
    pub candidates: Vec<(usize, f64)>,
    scores: Vec<Option<f64>>,
}

pub(crate) struct Bar {
    pub first_beat: usize,
    pub start: usize,
    pub end: usize,
    pub confidence: f64,
    pub rms_db: f64,
}

pub(crate) struct Join {
    pub from: usize,
    pub to: usize,
    pub similarity: f64,
    pub level_diff_db: f64,
    pub score: f64,
}

fn normalized(v: [f32; 12]) -> [f32; 12] {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n < 1e-6 {
        [0.0; 12]
    } else {
        v.map(|x| x / n)
    }
}

fn cosine(a: &[f32], b: &[f32]) -> f64 {
    let (mut ab, mut aa, mut bb) = (0.0_f64, 0.0_f64, 0.0_f64);
    for (x, y) in a.iter().zip(b) {
        ab += (*x as f64) * (*y as f64);
        aa += (*x as f64) * (*x as f64);
        bb += (*y as f64) * (*y as f64);
    }
    if aa < 1e-12 || bb < 1e-12 {
        0.0
    } else {
        ab / (aa * bb).sqrt()
    }
}

fn median_interval(beats: &[usize]) -> f64 {
    let mut d: Vec<usize> = beats.windows(2).map(|w| w[1] - w[0]).collect();
    if d.is_empty() {
        return 0.0;
    }
    d.sort_unstable();
    d[d.len() / 2] as f64
}

/// One unit-length pitch-class profile per beat, from the frames centred
/// between it and the next beat (the last beat spans one median interval).
/// Frames whose window reaches into the neighbouring beat are left out, up
/// to a quarter of the beat each side: a window centred just before the next
/// beat already hears it, and would move harmonic change a beat early.
pub(crate) fn beat_chroma(
    beats: &[usize],
    chroma: &[[f32; 12]],
    step: usize,
    half_window: usize,
) -> Vec<[f32; 12]> {
    let ibi = median_interval(beats).max(1.0) as usize;
    beats
        .iter()
        .enumerate()
        .map(|(i, &b)| {
            let end = beats.get(i + 1).copied().unwrap_or(b + ibi);
            let guard = half_window.min((end - b) / 4);
            let (lo, hi) = (
                (b + guard).div_ceil(step),
                (end - guard).div_ceil(step).min(chroma.len()),
            );
            let mut sum = [0.0_f32; 12];
            if lo < hi {
                for c in &chroma[lo..hi] {
                    for (s, v) in sum.iter_mut().zip(c) {
                        *s += v;
                    }
                }
            } else if let Some(c) = chroma.get(((b + end) / 2) / step) {
                sum = *c;
            }
            normalized(sum)
        })
        .collect()
}

/// Standard scores with the deviation floored at `min_sd`: a feature that
/// barely varies (the harmony of a click track, a near-empty band) keeps its
/// differences small instead of being stretched into evidence.
fn zscores(v: &[Option<f64>], min_sd: f64) -> Vec<Option<f64>> {
    let vals: Vec<f64> = v.iter().flatten().copied().collect();
    if vals.is_empty() {
        return v.to_vec();
    }
    let mean = vals.iter().sum::<f64>() / vals.len() as f64;
    let sd = (vals.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / vals.len() as f64).sqrt();
    v.iter()
        .map(|x| x.map(|x| (x - mean) / sd.max(min_sd)))
        .collect()
}

fn peak_near(env: &[f32], t: usize) -> f64 {
    let (a, b) = (t.saturating_sub(3), (t + 4).min(env.len()));
    env[a..b].iter().cloned().fold(0.0_f32, f32::max) as f64
}

/// Harmonic change across each beat: 1 − cosine of the summed pitch-class
/// profiles of the `w` beats before it and the `w` beats from it.
fn novelty(bc: &[[f32; 12]], w: usize) -> Vec<Option<f64>> {
    let n = bc.len();
    (0..n)
        .map(|i| {
            (i >= w && i + w <= n).then(|| {
                let mut pre = [0.0_f32; 12];
                let mut post = [0.0_f32; 12];
                for c in &bc[i - w..i] {
                    pre.iter_mut().zip(c).for_each(|(s, v)| *s += v);
                }
                for c in &bc[i..i + w] {
                    post.iter_mut().zip(c).for_each(|(s, v)| *s += v);
                }
                1.0 - cosine(&pre, &post)
            })
        })
        .collect()
}

/// Downbeat evidence per beat for a grouping of `g` beats, in weighted
/// z-scores: harmonic change at two scales, onset strength on the beat and
/// bass onset strength. Half a bar each side sees a chord change at the bar
/// line and none at a half bar that repeats the first half; about 0.6 s
/// each side places the change to the beat. Foote's novelty, summed over
/// both kernel widths.
fn beat_scores(
    beats: &[usize],
    bc: &[[f32; 12]],
    onset: &[f32],
    low: &[f32],
    g: usize,
) -> Vec<Option<f64>> {
    let n = beats.len();
    let wide = (g / 2).max(1);
    let narrow =
        ((NOVELTY_SECONDS * FPS / median_interval(beats).max(1.0)).round() as usize).clamp(1, wide);
    let zw = zscores(&novelty(bc, wide), NOVELTY_MIN_SD);
    let zn = if narrow == wide {
        zw.clone()
    } else {
        zscores(&novelty(bc, narrow), NOVELTY_MIN_SD)
    };
    let accent: Vec<Option<f64>> = beats.iter().map(|&b| Some(peak_near(onset, b))).collect();
    let bass: Vec<Option<f64>> = beats.iter().map(|&b| Some(peak_near(low, b))).collect();
    let za = zscores(&accent, ONSET_MIN_SD);
    // The low band speaks only where it carries onsets of its own; z-scores
    // of a near-empty band would turn spectral leakage into evidence.
    let mean = |v: &[Option<f64>]| v.iter().flatten().sum::<f64>() / n.max(1) as f64;
    let zb = if mean(&bass) >= BASS_PRESENT * mean(&accent) {
        zscores(&bass, ONSET_MIN_SD)
    } else {
        vec![None; n]
    };
    (0..n)
        .map(|i| {
            let h = match (zw[i], zn[i]) {
                (Some(a), Some(b)) => (a + b) / 2.0,
                _ => return None,
            };
            Some(W_HARMONY * h + W_ACCENT * za[i].unwrap_or(0.0) + W_BASS * zb[i].unwrap_or(0.0))
        })
        .collect()
}

/// Mean score per phase for a grouping.
fn phase_means(scores: &[Option<f64>], g: usize) -> Vec<f64> {
    (0..g)
        .map(|phase| {
            let v: Vec<f64> = scores
                .iter()
                .enumerate()
                .filter(|(i, _)| i % g == phase)
                .filter_map(|(_, s)| *s)
                .collect();
            if v.is_empty() {
                f64::NEG_INFINITY
            } else {
                v.iter().sum::<f64>() / v.len() as f64
            }
        })
        .collect()
}

/// Whether the lines `d` beats apart inside a bar of `means.len()` beats,
/// downbeat at `phase`, score like bar lines (`INNER_LINE_SHARE`).
fn inner_lines_hold(means: &[f64], phase: usize, d: usize) -> bool {
    let g = means.len();
    let inner: Vec<usize> = (1..g / d).map(|k| (phase + k * d) % g).collect();
    let rest: Vec<f64> = (0..g)
        .filter(|p| *p != phase && !inner.contains(p))
        .map(|p| means[p])
        .filter(|m| m.is_finite())
        .collect();
    if rest.is_empty() || inner.iter().any(|p| !means[*p].is_finite()) {
        return false;
    }
    let base = rest.iter().sum::<f64>() / rest.len() as f64;
    let line = means[phase] - base;
    let inner_rise = inner.iter().map(|p| means[*p]).sum::<f64>() / inner.len() as f64 - base;
    line > 0.0 && inner_rise >= INNER_LINE_SHARE * line
}

/// One scored grouping: its best downbeat phase, how far that phase's mean
/// score rises above the other beats, every phase's mean and the per-beat
/// scores behind them.
struct Grouping {
    g: usize,
    phase: usize,
    contrast: f64,
    means: Vec<f64>,
    scores: Vec<Option<f64>>,
}

pub(crate) fn choose_meter(
    beats: &[usize],
    bc: &[[f32; 12]],
    onset: &[f32],
    low: &[f32],
    fixed: Option<usize>,
) -> Option<Meter> {
    let ibi = median_interval(beats);
    if ibi <= 0.0 {
        return None;
    }
    let groupings: Vec<usize> = match fixed {
        Some(g) => vec![g],
        None => GROUPINGS
            .into_iter()
            .filter(|&g| {
                let seconds = g as f64 * ibi / FPS;
                (BAR_SECONDS.0..=BAR_SECONDS.1).contains(&seconds) && beats.len() >= MIN_BARS * g
            })
            .collect(),
    };
    let scored: Vec<Grouping> = groupings
        .into_iter()
        .filter_map(|g| {
            let scores = beat_scores(beats, bc, onset, low, g);
            let means = phase_means(&scores, g);
            let phase = (0..g).max_by(|a, b| means[*a].total_cmp(&means[*b]))?;
            if !means[phase].is_finite() {
                return None;
            }
            let rest: Vec<f64> = scores
                .iter()
                .enumerate()
                .filter(|(i, _)| i % g != phase)
                .filter_map(|(_, s)| *s)
                .collect();
            let rest_mean = if rest.is_empty() {
                0.0
            } else {
                rest.iter().sum::<f64>() / rest.len() as f64
            };
            Some(Grouping {
                g,
                phase,
                contrast: means[phase] - rest_mean,
                means,
                scores,
            })
        })
        .collect();
    let mut best = scored
        .iter()
        .max_by(|a, b| a.contrast.total_cmp(&b.contrast))?;
    while let Some(smaller) = scored
        .iter()
        .filter(|s| {
            s.g < best.g && best.g % s.g == 0 && inner_lines_hold(&best.means, best.phase, s.g)
        })
        .max_by_key(|s| s.g)
    {
        best = smaller;
    }
    let mut sorted = best.means.clone();
    sorted.sort_by(|a, b| b.total_cmp(a));
    let margin = if sorted.len() > 1 && sorted[1].is_finite() {
        sorted[0] - sorted[1]
    } else {
        0.0
    };
    let mut candidates: Vec<(usize, f64)> = scored.iter().map(|s| (s.g, s.contrast)).collect();
    candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
    Some(Meter {
        beats_per_bar: best.g,
        lines: bar_lines(&best.scores, best.g),
        confidence: margin.max(0.0).tanh(),
        candidates,
        scores: best.scores.clone(),
    })
}

/// Bar lines by dynamic programming over the beats, like the beat tracker
/// one level up: each line links to the one `g` beats back, or `g ± 1` at
/// `IRREGULAR_BAR_COST`, maximizing the summed downbeat scores. A beat the
/// tracker inserted or dropped (a held note in rubato) then costs one
/// irregular bar instead of shifting every later bar line.
fn bar_lines(scores: &[Option<f64>], g: usize) -> Vec<usize> {
    let n = scores.len();
    if n == 0 {
        return Vec::new();
    }
    let s = |i: usize| scores[i].unwrap_or(0.0);
    let mut best = vec![f64::NEG_INFINITY; n];
    let mut back: Vec<Option<usize>> = vec![None; n];
    for i in 0..n {
        if i < g {
            best[i] = s(i);
        }
        for len in [g - 1, g, g + 1] {
            if len == 0 || len > i || !best[i - len].is_finite() {
                continue;
            }
            let cost = if len == g { 0.0 } else { IRREGULAR_BAR_COST };
            let v = best[i - len] - cost + s(i);
            if v > best[i] {
                best[i] = v;
                back[i] = Some(i - len);
            }
        }
    }
    let tail = n.saturating_sub(g + 1);
    let Some(mut i) = (tail..n)
        .filter(|&i| best[i].is_finite())
        .max_by(|a, b| best[*a].total_cmp(&best[*b]))
    else {
        return Vec::new();
    };
    let mut lines = vec![i];
    while let Some(prev) = back[i] {
        lines.push(prev);
        i = prev;
    }
    lines.reverse();
    lines
}

/// Bars from the first downbeat on. A bar's confidence is how far its bar
/// line stands out from the beats inside the bar (logistic of the score
/// gap), halved where the independent onset feature confirms none of the
/// bar's beats. Only halved: on legato piano the energy feature loses the
/// pulse where the flux tracker still holds it.
pub(crate) fn bars(
    beats: &[usize],
    meter: &Meter,
    confirmed: &[bool],
    hop_energy: &[f32],
) -> Vec<Bar> {
    let g = meter.beats_per_bar;
    let ibi = median_interval(beats);
    let n = hop_energy.len();
    meter
        .lines
        .iter()
        .enumerate()
        .map(|(k, &first)| {
            let next = meter.lines.get(k + 1).copied();
            let start = beats[first];
            let end = next
                .map(|i| beats[i])
                .unwrap_or_else(|| (start + (g as f64 * ibi).round() as usize).min(n));
            let inside = first..next.unwrap_or(first + g).min(beats.len());
            let share =
                inside.clone().filter(|&i| confirmed[i]).count() as f64 / inside.len() as f64;
            let others: Vec<f64> = inside
                .clone()
                .skip(1)
                .filter_map(|i| meter.scores[i])
                .collect();
            let stand_out = match (meter.scores[first], others.is_empty()) {
                (Some(s), false) => {
                    let gap = s - others.iter().sum::<f64>() / others.len() as f64;
                    1.0 / (1.0 + (-gap).exp())
                }
                _ => 0.5,
            };
            let span = &hop_energy[start.min(n)..end.clamp(start.min(n), n)];
            let energy = span.iter().map(|e| *e as f64).sum::<f64>() / span.len().max(1) as f64;
            Bar {
                first_beat: first,
                start,
                end,
                confidence: stand_out * (0.5 + 0.5 * share),
                rms_db: (10.0 * energy.max(1e-12).log10()).max(-120.0),
            }
        })
        .collect()
}

/// Join order: higher score first, then earlier bars, so ties are stable.
struct Ranked(Join);

impl Ranked {
    fn key(&self) -> (f64, std::cmp::Reverse<usize>, std::cmp::Reverse<usize>) {
        (
            self.0.score,
            std::cmp::Reverse(self.0.from),
            std::cmp::Reverse(self.0.to),
        )
    }
}
impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == std::cmp::Ordering::Equal
    }
}
impl Eq for Ranked {}
impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        let (a, b) = (self.key(), other.key());
        a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(&b.2))
    }
}

/// Ranked joins "end of bar X → start of bar Y". The cut is continuous when
/// X sounds like Y−1 (the bar that normally precedes Y) and X+1 like Y (the
/// bar that normally follows X): beat-synchronous pitch-class profiles,
/// compared beat by beat. Returns the best `max` joins and how many pairs
/// qualified.
pub(crate) fn joins(bars: &[Bar], bc: &[[f32; 12]], g: usize, max: usize) -> (Vec<Join>, usize) {
    let prints: Vec<Vec<f32>> = bars
        .iter()
        .map(|b| {
            (b.first_beat..b.first_beat + g)
                .flat_map(|i| bc.get(i).copied().unwrap_or([0.0; 12]))
                .collect()
        })
        .collect();
    let n = bars.len();
    // Only the best scores are kept while scanning: 20 min of short bars
    // is millions of pairs.
    let mut best: std::collections::BinaryHeap<std::cmp::Reverse<Ranked>> = Default::default();
    let pool = max.saturating_mul(JOIN_POOL);
    let mut count = 0;
    for x in 0..n {
        for y in 1..n {
            let jump = y as i64 - (x as i64 + 1);
            if jump.abs() < MIN_JUMP_BARS {
                continue;
            }
            count += 1;
            let (mut sim, mut parts) = (cosine(&prints[x], &prints[y - 1]), 1.0);
            let mut level = (bars[x].rms_db - bars[y - 1].rms_db).abs();
            if x + 1 < n {
                sim += cosine(&prints[x + 1], &prints[y]);
                parts += 1.0;
                level = level.max((bars[x + 1].rms_db - bars[y].rms_db).abs());
            }
            let similarity = sim / parts;
            let join = Ranked(Join {
                from: x,
                to: y,
                similarity,
                level_diff_db: level,
                score: similarity - level / LEVEL_COST_DB,
            });
            if best.len() < pool {
                best.push(std::cmp::Reverse(join));
            } else if best.peek().is_some_and(|w| join > w.0) {
                best.pop();
                best.push(std::cmp::Reverse(join));
            }
        }
    }
    let mut ranked: Vec<Ranked> = best.into_iter().map(|r| r.0).collect();
    ranked.sort_unstable();
    ranked.reverse();
    let ranked = ranked.into_iter().map(|r| r.0);
    // A repeated passage makes a diagonal of near-equal joins; keep one per
    // neighbourhood.
    let mut kept: Vec<Join> = Vec::new();
    for j in ranked {
        if kept.len() == max {
            break;
        }
        if kept
            .iter()
            .all(|k| k.from.abs_diff(j.from) > 1 || k.to.abs_diff(j.to) > 1)
        {
            kept.push(j);
        }
    }
    (kept, count)
}
