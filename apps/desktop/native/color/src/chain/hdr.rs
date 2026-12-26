//! HDR input operations and the SMPTE ST 2094-50 Annex C reference white
//! tone mapping operator. See the colour crate README for display policy.

use super::{literal, Matrix};
use std::f64::consts::LN_2;

pub(super) const HLG_PEAK: f64 = 1000.;
const SYSTEM_GAMMA: f64 = 1.2;
pub(super) const PQ_PEAK: f64 = 10000.;
const KAPPA: f64 = 0.65;
/// Annex C, formula C.2 fixes this ratio independently of display policy.
const ANNEX_C_HEADROOM_RATIO: f64 = 1000. / 203.;
const DEFAULT_WHITE: f64 = 203.;
const DEFAULT_PEAK: f64 = 1000.;

/// Display policy and source light level in nits.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hdr {
    pub reference_white: f64,
    pub content_peak: f64,
}

impl Default for Hdr {
    fn default() -> Self {
        Self {
            reference_white: DEFAULT_WHITE,
            content_peak: DEFAULT_PEAK,
        }
    }
}

const M1: f64 = 1305. / 8192.;
const M2: f64 = 2523. / 32.;
const C1: f64 = 107. / 128.;
const C2: f64 = 2413. / 128.;
const C3: f64 = 2392. / 128.;

pub(super) fn pq(v: f64) -> f64 {
    let p = v.powf(1. / M2);
    ((p - C1).max(0.) / (C2 - C3 * p)).powf(1. / M1)
}

pub(super) fn pq_wgsl() -> String {
    format!("    let p = pow(rgb, vec3f({}));\n    rgb = pow(max(p - {}, vec3f(0.0)) / ({} - {} * p), vec3f({}));\n",
        literal(1. / M2), literal(C1), literal(C2), literal(C3), literal(1. / M1))
}

const A: f64 = 0.17883277;
const B: f64 = 0.28466892;
const C: f64 = 0.55991073;

pub(super) fn hlg(v: f64) -> f64 {
    if v <= 0.5 {
        v * v / 3.
    } else {
        (((v - C) / A).exp() + B) / 12.
    }
}

pub(super) fn hlg_wgsl() -> String {
    format!("    rgb = select((exp((rgb - {}) / {}) + {}) / 12.0, rgb * rgb / 3.0, rgb <= vec3f(0.5));\n",
        literal(C), literal(A), literal(B))
}

fn luma() -> [f64; 3] {
    let coef = Matrix::Bt2020Ncl.coef();
    [coef.kr, 1. - coef.kr - coef.kb, coef.kb]
}

pub(super) fn ootf(rgb: [f64; 3]) -> [f64; 3] {
    let y: f64 = rgb.into_iter().zip(luma()).map(|(v, w)| v * w).sum();
    let scale = y.powf(SYSTEM_GAMMA - 1.);
    rgb.map(|v| v * scale)
}

pub(super) fn ootf_wgsl() -> String {
    format!(
        "    rgb *= pow(dot(rgb, vec3f({})), {});\n",
        luma().map(literal).join(", "),
        literal(SYSTEM_GAMMA - 1.)
    )
}

const BREAK: f64 = 0.0031308;
const LINEAR: f64 = 12.92;
const OFFSET: f64 = 0.055;
const EXPONENT: f64 = 1. / 2.4;

pub(super) fn srgb(v: f64) -> f64 {
    if v <= BREAK {
        LINEAR * v
    } else {
        (1. + OFFSET) * v.powf(EXPONENT) - OFFSET
    }
}

pub(super) fn srgb_wgsl() -> String {
    format!(
        "    rgb = select({} * pow(rgb, vec3f({})) - {}, {} * rgb, rgb <= vec3f({}));\n",
        literal(1. + OFFSET),
        literal(EXPONENT),
        literal(OFFSET),
        literal(LINEAR),
        literal(BREAK)
    )
}

/// Each knot carries input, log2 gain and its derivative in linear input.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Curve([[f64; 3]; 8]);

impl Curve {
    pub(super) fn new(hdr: Hdr) -> Self {
        let peak = hdr.content_peak / hdr.reference_white;
        let headroom = peak.log2();
        let white = 1. - 0.5 * (headroom / ANNEX_C_HEADROOM_RATIO.log2()).min(1.);
        Self(std::array::from_fn(|i| {
            let t = i as f64 / 7.;
            let u = 1. - t;
            let bezier = |start, control, end| {
                let a = u * start + t * control;
                let b = u * control + t * end;
                (u * a + t * b, 2. * (b - a))
            };
            let (x, dx) = bezier(1., 1. - KAPPA + KAPPA / white, peak);
            let (y, dy) = bezier(white, (1. - KAPPA) * white + KAPPA, 1.);
            [x, (y / x).log2(), (x * dy / dx - y) / (LN_2 * x * y)]
        }))
    }

    pub(super) fn gain(&self, max: f64) -> f64 {
        let points = &self.0;
        if max <= points[0][0] {
            return points[0][1];
        }
        for &[[x, y, m], [next, z, n]] in points.array_windows() {
            if max < next {
                let width = next - x;
                let t = (max - x) / width;
                let u = 1. - t;
                return y + (z - y) * t * t * (1. + 2. * u) + width * t * u * (u * m - t * n);
            }
        }
        let [x, y, _] = points[7];
        y + (x / max).log2()
    }

    pub(super) fn wgsl(&self) -> String {
        let knots = self
            .0
            .map(|p| format!("vec3f({})", p.map(literal).join(", ")));
        let mut body = format!(
            "    let peak = max(max(rgb.r, rgb.g), rgb.b);
    var lo = {};
    var hi = {};
    if peak <= lo.x {{
        rgb *= exp2(lo.y);
    }} else if peak >= {} {{
        rgb /= peak;
    }} else {{
",
            knots[0],
            knots[1],
            literal(self.0[7][0])
        );
        for next in &knots[2..] {
            body += &format!("        if peak >= hi.x {{ lo = hi; hi = {next}; }}\n");
        }
        body += "        let width = hi.x - lo.x;
        let t = (peak - lo.x) / width;
        let u = 1.0 - t;
        let gain = lo.y + (hi.y - lo.y) * t * t * (1.0 + 2.0 * u) + width * t * u * (u * lo.z - t * hi.z);
        rgb *= exp2(gain);
    }
";
        body
    }
}

#[cfg(test)]
mod tests;
