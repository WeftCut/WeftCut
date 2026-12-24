//! Frame features from mono 48 kHz PCM, computed in one streaming pass so a
//! whole track never sits in memory: two onset envelopes and the hop energy
//! at 100 frames/s, and a pitch-class profile at 20 frames/s.

use super::fft::RealFft;

pub(crate) const SAMPLE_RATE: usize = 48_000;
/// 10 ms: the frame rate of the onset envelopes, the beat grid and the DP.
pub(crate) const HOP: usize = 480;
/// 42.7 ms Hann window for the onset spectrogram.
const ONSET_N: usize = 2048;
/// Spectral flux compares a frame with the one 20 ms back, about half a
/// window, so a slow attack is not split across two small rises.
const FLUX_LAG: usize = 2;
/// Log compression `log10(1 + LOG_GAIN · m)` of a magnitude where a
/// full-scale sine reads 1: about 60 dB of range before the log flattens.
const LOG_GAIN: f32 = 1000.0;
/// Bands below this centre feed the low (bass and kick) onset envelope.
const LOW_BAND_HZ: f64 = 250.0;
/// The band whose log-energy rise is the second, independent onset feature.
const ENERGY_BAND_HZ: (f64, f64) = (120.0, 6000.0);

/// The pitch-class path runs on a 4× decimated signal: a 2048-point window
/// at 12 kHz is 171 ms, 5.9 Hz per bin, which separates semitones from about
/// 100 Hz up.
const DECIMATE: usize = 4;
const CHROMA_N: usize = 2048;
/// 50 ms: one pitch-class frame per `CHROMA_STEP` onset frames.
const CHROMA_HOP: usize = 600;
pub(crate) const CHROMA_STEP: usize = CHROMA_HOP * DECIMATE / HOP;
/// Half a pitch-class window, in onset frames (85 ms).
pub(crate) const CHROMA_HALF_WINDOW: usize = CHROMA_N * DECIMATE / 2 / HOP;
const CHROMA_HZ: (f64, f64) = (100.0, 2100.0);
/// Anti-alias FIR before decimation. Only 0–2.1 kHz must stay clean, so
/// content above 9.9 kHz (which folds onto it at 12 kHz) is what must be
/// stopped; a short Blackman-windowed sinc does that.
const FIR_TAPS: usize = 48;
const FIR_CUTOFF_HZ: f64 = 3000.0;

pub(crate) struct Features {
    /// Log-filtered spectral flux, one value per 10 ms hop.
    pub onset: Vec<f32>,
    /// The same flux over the bands below `LOW_BAND_HZ`.
    pub onset_low: Vec<f32>,
    /// Rise of the 120 Hz–6 kHz band log-energy: an onset feature that
    /// shares no band weighting with `onset`, for the agreement check.
    pub energy_rise: Vec<f32>,
    /// Mean square of each hop's samples (bar loudness).
    pub hop_energy: Vec<f32>,
    /// Log-compressed pitch-class profile, one per `CHROMA_STEP` hops.
    pub chroma: Vec<[f32; 12]>,
}

/// Frames a stream with centred windows: frame k covers samples
/// `[k·hop − n/2, k·hop + n/2)`, zero-padded at both ends.
struct Framer {
    n: usize,
    hop: usize,
    buf: Vec<f32>,
    next: usize,
    emitted: usize,
    total: usize,
}

impl Framer {
    fn new(n: usize, hop: usize) -> Self {
        Self {
            n,
            hop,
            buf: vec![0.0; n / 2],
            next: 0,
            emitted: 0,
            total: 0,
        }
    }

    fn push(&mut self, x: &[f32], f: &mut impl FnMut(&[f32])) {
        self.total += x.len();
        self.buf.extend_from_slice(x);
        self.drain(usize::MAX, f);
    }

    fn finish(&mut self, f: &mut impl FnMut(&[f32])) {
        self.buf
            .extend(std::iter::repeat_n(0.0, self.n / 2 + self.hop));
        self.drain(self.total.div_ceil(self.hop), f);
    }

    fn drain(&mut self, limit: usize, f: &mut impl FnMut(&[f32])) {
        while self.emitted < limit && self.next + self.n <= self.buf.len() {
            f(&self.buf[self.next..self.next + self.n]);
            self.next += self.hop;
            self.emitted += 1;
        }
        if self.next >= 1 << 16 {
            self.buf.drain(..self.next);
            self.next = 0;
        }
    }
}

fn hann(n: usize) -> Vec<f32> {
    (0..n)
        .map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos()) as f32)
        .collect()
}

/// Triangular filters on a semitone grid from 30 Hz to 16 kHz, merged where
/// two centres land on one FFT bin (madmom's log filterbank with unique
/// filters). Each filter sums to 1, so a band reads as a mean magnitude.
/// Returns `(first_bin, weights, centre_hz)` per band.
fn log_filterbank(n: usize, sr: usize) -> Vec<(usize, Vec<f32>, f64)> {
    let bin_hz = sr as f64 / n as f64;
    let mut bins: Vec<usize> = Vec::new();
    let mut f = 30.0_f64;
    while f <= 16_000.0 {
        let b = (f / bin_hz).round() as usize;
        if bins.last() != Some(&b) {
            bins.push(b);
        }
        f *= 2f64.powf(1.0 / 12.0);
    }
    bins.windows(3)
        .map(|w| {
            let (lo, mid, hi) = (w[0], w[1], w[2]);
            let mut weights: Vec<f32> = (lo..=hi)
                .map(|k| {
                    if k <= mid {
                        (k - lo) as f32 / (mid - lo).max(1) as f32
                    } else {
                        (hi - k) as f32 / (hi - mid).max(1) as f32
                    }
                })
                .collect();
            if weights.iter().all(|w| *w == 0.0) {
                weights[mid - lo] = 1.0;
            }
            let sum: f32 = weights.iter().sum();
            weights.iter_mut().for_each(|w| *w /= sum);
            (lo, weights, mid as f64 * bin_hz)
        })
        .collect()
}

/// Each bin between `CHROMA_HZ` gives its magnitude to the nearest pitch
/// class, weighted down linearly to zero half a semitone away.
fn chroma_map(n: usize, sr: usize) -> Vec<(usize, usize, f32)> {
    let bin_hz = sr as f64 / n as f64;
    (1..=n / 2)
        .filter_map(|k| {
            let f = k as f64 * bin_hz;
            if !(CHROMA_HZ.0..=CHROMA_HZ.1).contains(&f) {
                return None;
            }
            let midi = 69.0 + 12.0 * (f / 440.0).log2();
            let nearest = midi.round();
            let weight = 1.0 - 2.0 * (midi - nearest).abs();
            (weight > 0.0).then(|| (k, (nearest as i64).rem_euclid(12) as usize, weight as f32))
        })
        .collect()
}

fn fir() -> Vec<f32> {
    let fc = FIR_CUTOFF_HZ / SAMPLE_RATE as f64;
    let m = (FIR_TAPS - 1) as f64;
    let taps: Vec<f64> = (0..FIR_TAPS)
        .map(|i| {
            let x = i as f64 - m / 2.0;
            let sinc = if x == 0.0 {
                2.0 * fc
            } else {
                (2.0 * std::f64::consts::PI * fc * x).sin() / (std::f64::consts::PI * x)
            };
            let a = 2.0 * std::f64::consts::PI * i as f64 / m;
            sinc * (0.42 - 0.5 * a.cos() + 0.08 * (2.0 * a).cos())
        })
        .collect();
    let sum: f64 = taps.iter().sum();
    taps.iter().map(|t| (t / sum) as f32).collect()
}

pub(crate) struct Extractor {
    onset_framer: Framer,
    onset_fft: RealFft,
    onset_window: Vec<f32>,
    onset_norm: f32,
    bands: Vec<(usize, Vec<f32>, f64)>,
    low_bands: usize,
    energy_bins: (usize, usize),
    history: Vec<Vec<f32>>,
    energy_history: Vec<f32>,
    frame: Vec<f32>,
    mags: Vec<f32>,
    hop_acc: (f64, usize),
    fir: Vec<f32>,
    ring: Vec<f32>,
    ring_pos: usize,
    phase: usize,
    decimated: Vec<f32>,
    chroma_framer: Framer,
    chroma_fft: RealFft,
    chroma_window: Vec<f32>,
    chroma_norm: f32,
    chroma_map: Vec<(usize, usize, f32)>,
    chroma_mags: Vec<f32>,
    out: Features,
}

impl Extractor {
    pub fn new() -> Self {
        let bands = log_filterbank(ONSET_N, SAMPLE_RATE);
        let low_bands = bands.iter().filter(|b| b.2 < LOW_BAND_HZ).count();
        let bin_hz = SAMPLE_RATE as f64 / ONSET_N as f64;
        let onset_window = hann(ONSET_N);
        let chroma_window = hann(CHROMA_N);
        Self {
            onset_framer: Framer::new(ONSET_N, HOP),
            onset_fft: RealFft::new(ONSET_N),
            onset_norm: 2.0 / onset_window.iter().sum::<f32>(),
            onset_window,
            history: Vec::new(),
            energy_history: Vec::new(),
            low_bands,
            energy_bins: (
                (ENERGY_BAND_HZ.0 / bin_hz).round() as usize,
                (ENERGY_BAND_HZ.1 / bin_hz).round() as usize,
            ),
            bands,
            frame: vec![0.0; CHROMA_N.max(ONSET_N)],
            mags: vec![0.0; ONSET_N / 2 + 1],
            hop_acc: (0.0, 0),
            fir: fir(),
            ring: vec![0.0; FIR_TAPS],
            ring_pos: 0,
            phase: 0,
            decimated: Vec::new(),
            chroma_framer: Framer::new(CHROMA_N, CHROMA_HOP),
            chroma_fft: RealFft::new(CHROMA_N),
            chroma_norm: 2.0 / chroma_window.iter().sum::<f32>(),
            chroma_window,
            chroma_map: chroma_map(CHROMA_N, SAMPLE_RATE / DECIMATE),
            chroma_mags: vec![0.0; CHROMA_N / 2 + 1],
            out: Features {
                onset: Vec::new(),
                onset_low: Vec::new(),
                energy_rise: Vec::new(),
                hop_energy: Vec::new(),
                chroma: Vec::new(),
            },
        }
    }

    pub fn push(&mut self, mono: &[f32]) {
        for &x in mono {
            self.hop_acc.0 += (x as f64) * (x as f64);
            self.hop_acc.1 += 1;
            if self.hop_acc.1 == HOP {
                self.out
                    .hop_energy
                    .push((self.hop_acc.0 / HOP as f64) as f32);
                self.hop_acc = (0.0, 0);
            }
            self.ring[self.ring_pos] = x;
            self.ring_pos = (self.ring_pos + 1) % FIR_TAPS;
            self.phase += 1;
            if self.phase == DECIMATE {
                self.phase = 0;
                let mut y = 0.0;
                for (i, h) in self.fir.iter().enumerate() {
                    y += h * self.ring[(self.ring_pos + i) % FIR_TAPS];
                }
                self.decimated.push(y);
            }
        }
        let mut onset = std::mem::replace(&mut self.onset_framer, Framer::new(0, 1));
        onset.push(mono, &mut |f| self.onset_frame(f));
        self.onset_framer = onset;
        self.flush_decimated();
    }

    pub fn finish(mut self) -> Features {
        if self.hop_acc.1 > 0 {
            self.out
                .hop_energy
                .push((self.hop_acc.0 / self.hop_acc.1 as f64) as f32);
        }
        let mut onset = std::mem::replace(&mut self.onset_framer, Framer::new(0, 1));
        onset.finish(&mut |f| self.onset_frame(f));
        self.flush_decimated();
        let mut chroma = std::mem::replace(&mut self.chroma_framer, Framer::new(0, 1));
        chroma.finish(&mut |f| self.chroma_frame(f));
        let n = self.out.onset.len();
        self.out.hop_energy.resize(n, 0.0);
        self.out.chroma.resize(n.div_ceil(CHROMA_STEP), [0.0; 12]);
        self.out
    }

    fn flush_decimated(&mut self) {
        let block = std::mem::take(&mut self.decimated);
        let mut chroma = std::mem::replace(&mut self.chroma_framer, Framer::new(0, 1));
        chroma.push(&block, &mut |f| self.chroma_frame(f));
        self.chroma_framer = chroma;
        self.decimated = block;
        self.decimated.clear();
    }

    fn onset_frame(&mut self, samples: &[f32]) {
        for (d, (s, w)) in self
            .frame
            .iter_mut()
            .zip(samples.iter().zip(&self.onset_window))
        {
            *d = s * w;
        }
        self.onset_fft
            .magnitudes(&self.frame[..ONSET_N], &mut self.mags);
        let norm = self.onset_norm;
        let bands: Vec<f32> = self
            .bands
            .iter()
            .map(|(lo, w, _)| {
                let m: f32 = w
                    .iter()
                    .zip(&self.mags[*lo..])
                    .map(|(w, m)| w * m * norm)
                    .sum();
                (1.0 + LOG_GAIN * m).log10()
            })
            .collect();
        let energy: f32 = self.mags[self.energy_bins.0..=self.energy_bins.1]
            .iter()
            .map(|m| (m * norm).powi(2))
            .sum();
        let log_energy = (1e-10 + energy).log10();
        let (mut flux, mut low, mut rise) = (0.0, 0.0, 0.0);
        if self.history.len() == FLUX_LAG {
            let past = &self.history[0];
            for (i, (now, then)) in bands.iter().zip(past).enumerate() {
                let d = (now - then).max(0.0);
                flux += d;
                if i < self.low_bands {
                    low += d;
                }
            }
            rise = (log_energy - self.energy_history[0]).max(0.0);
            self.history.remove(0);
            self.energy_history.remove(0);
        }
        self.history.push(bands);
        self.energy_history.push(log_energy);
        self.out.onset.push(flux);
        self.out.onset_low.push(low);
        self.out.energy_rise.push(rise);
    }

    fn chroma_frame(&mut self, samples: &[f32]) {
        for (d, (s, w)) in self
            .frame
            .iter_mut()
            .zip(samples.iter().zip(&self.chroma_window))
        {
            *d = s * w;
        }
        self.chroma_fft
            .magnitudes(&self.frame[..CHROMA_N], &mut self.chroma_mags);
        let mut c = [0.0_f32; 12];
        for &(k, pc, w) in &self.chroma_map {
            // Log compression keeps one loud partial from owning the profile.
            c[pc] += w * (1.0 + 100.0 * self.chroma_mags[k] * self.chroma_norm).ln();
        }
        self.out.chroma.push(c);
    }
}

/// Removes the slow trend from an onset envelope (a 1 s moving mean) and
/// half-wave rectifies it.
fn detrend(raw: &[f32]) -> Vec<f32> {
    let n = raw.len();
    let half = 50;
    let mut prefix = vec![0.0_f64; n + 1];
    for (i, v) in raw.iter().enumerate() {
        prefix[i + 1] = prefix[i] + *v as f64;
    }
    (0..n)
        .map(|i| {
            let (a, b) = (i.saturating_sub(half), (i + half + 1).min(n));
            let mean = (prefix[b] - prefix[a]) / (b - a) as f64;
            (raw[i] as f64 - mean).max(0.0) as f32
        })
        .collect()
}

fn deviation(v: &[f32]) -> f64 {
    let n = v.len().max(1) as f64;
    let mean = v.iter().map(|x| *x as f64).sum::<f64>() / n;
    (v.iter().map(|x| (*x as f64 - mean).powi(2)).sum::<f64>() / n).sqrt()
}

fn scaled(v: Vec<f32>, sd: f64) -> Vec<f32> {
    if sd < 1e-6 {
        return vec![0.0; v.len()];
    }
    v.into_iter().map(|x| (x as f64 / sd) as f32).collect()
}

/// Detrends an onset envelope and scales it to unit standard deviation, the
/// normalization the DP tracker's tightness is calibrated against. A flat
/// envelope stays all zero.
pub(crate) fn normalize_envelope(raw: &[f32]) -> Vec<f32> {
    let v = detrend(raw);
    let sd = deviation(&v);
    scaled(v, sd)
}

/// The broadband flux and the low-band flux, both detrended and scaled by
/// the broadband flux's deviation, so the low band keeps its true size
/// beside the broadband one.
pub(crate) fn normalize_pair(broad: &[f32], low: &[f32]) -> (Vec<f32>, Vec<f32>) {
    let b = detrend(broad);
    let sd = deviation(&b);
    (scaled(b, sd), scaled(detrend(low), sd))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extract(samples: &[f32]) -> Features {
        let mut x = Extractor::new();
        for chunk in samples.chunks(10_007) {
            x.push(chunk);
        }
        x.finish()
    }

    #[test]
    fn one_frame_per_hop_whatever_the_chunking() {
        let samples: Vec<f32> = (0..SAMPLE_RATE * 3 + 123)
            .map(|i| (i as f32 * 0.01).sin() * 0.1)
            .collect();
        let a = extract(&samples);
        let mut x = Extractor::new();
        x.push(&samples);
        let b = x.finish();
        assert_eq!(a.onset.len(), samples.len().div_ceil(HOP));
        assert_eq!(a.onset, b.onset);
        assert_eq!(a.chroma, b.chroma);
        assert_eq!(a.hop_energy.len(), a.onset.len());
        assert_eq!(a.chroma.len(), a.onset.len().div_ceil(CHROMA_STEP));
    }

    #[test]
    fn a_tone_lands_in_its_pitch_class() {
        // A4 and its octave: pitch class 9 dominates.
        let samples: Vec<f32> = (0..SAMPLE_RATE * 2)
            .map(|i| {
                let t = i as f64 / SAMPLE_RATE as f64;
                (0.3 * (2.0 * std::f64::consts::PI * 440.0 * t).sin()
                    + 0.2 * (2.0 * std::f64::consts::PI * 220.0 * t).sin()) as f32
            })
            .collect();
        let f = extract(&samples);
        let mid = f.chroma[f.chroma.len() / 2];
        let top = (0..12).max_by(|a, b| mid[*a].total_cmp(&mid[*b])).unwrap();
        assert_eq!(top, 9);
    }

    #[test]
    fn an_attack_peaks_the_flux_at_its_time() {
        let mut samples = vec![0.0_f32; SAMPLE_RATE * 2];
        for (i, s) in samples[SAMPLE_RATE..].iter_mut().enumerate() {
            *s = 0.5 * (i as f32 * 0.07).sin() * (-(i as f32) / 4800.0).exp();
        }
        let f = extract(&samples);
        let peak = (0..f.onset.len())
            .max_by(|a, b| f.onset[*a].total_cmp(&f.onset[*b]))
            .unwrap();
        // The attack at 1.000 s; the window is 43 ms wide.
        assert!((peak as i64 - 100).abs() <= 3, "flux peak at frame {peak}");
    }
}
