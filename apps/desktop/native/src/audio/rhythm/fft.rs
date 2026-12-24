//! Magnitude spectrum of a real frame: an iterative radix-2 FFT over half the
//! frame, unpacked into the real-input spectrum. The analysis needs two fixed
//! power-of-two sizes and magnitudes only, so a crate would buy speed this
//! tool does not need (ADR 0203).

use std::f64::consts::PI;

pub(crate) struct RealFft {
    n: usize,
    /// e^{-2πik/(n/2)}, k < n/4: twiddles of the half-size complex FFT.
    half: Vec<(f64, f64)>,
    /// e^{-2πik/n}, k ≤ n/2: twiddles of the real-input unpacking.
    unpack: Vec<(f64, f64)>,
    bitrev: Vec<usize>,
    buf: Vec<(f64, f64)>,
}

impl RealFft {
    pub fn new(n: usize) -> Self {
        assert!(
            n.is_power_of_two() && n >= 4,
            "real FFT size must be a power of two"
        );
        let m = n / 2;
        let bits = m.trailing_zeros();
        let bitrev = (0..m)
            .map(|i| {
                if bits == 0 {
                    0
                } else {
                    i.reverse_bits() >> (usize::BITS - bits)
                }
            })
            .collect();
        let tw = |k: usize, len: usize| {
            let a = -2.0 * PI * k as f64 / len as f64;
            (a.cos(), a.sin())
        };
        Self {
            n,
            half: (0..m / 2).map(|k| tw(k, m)).collect(),
            unpack: (0..=m).map(|k| tw(k, n)).collect(),
            bitrev,
            buf: vec![(0.0, 0.0); m],
        }
    }

    /// `|X[k]|` for k in 0..=n/2 into `out` (length n/2 + 1).
    pub fn magnitudes(&mut self, frame: &[f32], out: &mut [f32]) {
        let m = self.n / 2;
        assert_eq!(frame.len(), self.n);
        assert_eq!(out.len(), m + 1);
        for i in 0..m {
            self.buf[self.bitrev[i]] = (frame[2 * i] as f64, frame[2 * i + 1] as f64);
        }
        let mut len = 2;
        while len <= m {
            let step = m / len;
            for start in (0..m).step_by(len) {
                for j in 0..len / 2 {
                    let (wr, wi) = self.half[j * step];
                    let (ar, ai) = self.buf[start + j];
                    let (br, bi) = self.buf[start + j + len / 2];
                    let (tr, ti) = (br * wr - bi * wi, br * wi + bi * wr);
                    self.buf[start + j] = (ar + tr, ai + ti);
                    self.buf[start + j + len / 2] = (ar - tr, ai - ti);
                }
            }
            len *= 2;
        }
        // Z = FFT(x[2k] + i·x[2k+1]); X[k] = E[k] + e^{-2πik/n}·O[k] with
        // E = (Z[k] + conj Z[m-k]) / 2 and O = (Z[k] - conj Z[m-k]) / 2i.
        for (k, slot) in out.iter_mut().enumerate() {
            let (zr, zi) = self.buf[k % m];
            let (cr, ci) = self.buf[(m - k) % m];
            let (er, ei) = ((zr + cr) / 2.0, (zi - ci) / 2.0);
            let (or, oi) = ((zi + ci) / 2.0, (cr - zr) / 2.0);
            let (wr, wi) = self.unpack[k];
            let (xr, xi) = (er + or * wr - oi * wi, ei + or * wi + oi * wr);
            *slot = (xr * xr + xi * xi).sqrt() as f32;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_a_direct_dft() {
        let n = 64;
        let frame: Vec<f32> = (0..n)
            .map(|i| ((i * 7919) % 97) as f32 / 97.0 - 0.5 + (i as f32 * 0.3).sin())
            .collect();
        let mut fft = RealFft::new(n);
        let mut got = vec![0.0; n / 2 + 1];
        fft.magnitudes(&frame, &mut got);
        for (k, g) in got.iter().enumerate() {
            let (mut re, mut im) = (0.0_f64, 0.0_f64);
            for (i, x) in frame.iter().enumerate() {
                let a = -2.0 * PI * (k * i) as f64 / n as f64;
                re += *x as f64 * a.cos();
                im += *x as f64 * a.sin();
            }
            let want = (re * re + im * im).sqrt();
            assert!(
                (*g as f64 - want).abs() < 1e-3 * (1.0 + want),
                "bin {k}: {g} vs {want}"
            );
        }
    }
}
