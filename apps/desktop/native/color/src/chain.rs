//! Colour descriptions and the conversions between them. A conversion is a short
//! list of operations that can be printed as WGSL or evaluated in f64; the f64
//! result is the reference the GPU is held to.

mod hdr;
pub use hdr::Hdr;

use crate::{
    apply, inverse_coef, norm_consts, primaries_to_bt709, Mat3, Matrix, Primaries, DISPLAY_GAMMA,
};

/// What a picture's samples mean.
///
/// YCbCr samples are code values (0..=255, 0..=1023). RGB samples are nominal
/// 0..=1, and `bits` says how finely they are quantized.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ColorDesc {
    pub primaries: Primaries,
    pub transfer: Transfer,
    pub encoding: Encoding,
    pub full_range: bool,
    /// `None`: floating point.
    pub bits: Option<u8>,
    pub alpha: Alpha,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transfer {
    /// BT.709 and BT.601 video as a reference display shows it.
    Bt1886,
    Srgb,
    Pq,
    Hlg,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Encoding {
    Rgb,
    YCbCr(Matrix),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Alpha {
    Opaque,
    Straight,
    Premultiplied,
}

impl ColorDesc {
    /// Where layers are composited by default: the delivery signal itself, at
    /// higher precision.
    pub const WORKING: ColorDesc = ColorDesc {
        primaries: Primaries::Bt709,
        transfer: Transfer::Bt1886,
        encoding: Encoding::Rgb,
        full_range: true,
        bits: None,
        alpha: Alpha::Premultiplied,
    };

    /// A decoded still or a colour the user picked.
    pub const SRGB_STRAIGHT: ColorDesc = ColorDesc {
        primaries: Primaries::Bt709,
        transfer: Transfer::Srgb,
        encoding: Encoding::Rgb,
        full_range: true,
        bits: Some(8),
        alpha: Alpha::Straight,
    };

    /// The working picture rounded for an eight-bit surface.
    pub const RGBA8_PREMULTIPLIED: ColorDesc = ColorDesc {
        bits: Some(8),
        ..ColorDesc::WORKING
    };
}

/// No conversion exists between the two. The host keeps its own renderer for
/// such a project; nothing is relabelled to make it fit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unsupported {
    pub from: ColorDesc,
    pub to: ColorDesc,
}

impl std::fmt::Display for Unsupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "no colour conversion from {:?} to {:?}",
            self.from, self.to
        )
    }
}

impl std::error::Error for Unsupported {}

#[derive(Clone, Debug, PartialEq)]
enum Op {
    Affine {
        matrix: Mat3,
        offset: [f64; 3],
    },
    /// Of non-negative values: a clamp precedes it.
    Power(f64),
    PqEotf,
    HlgInverseOetf,
    HlgOotf,
    Scale(f64),
    Gain(Box<hdr::Curve>),
    SrgbEncode,
    Clamp,
    Premultiply,
    /// Colour and alpha to the nearest of `levels` steps.
    Quantize {
        levels: f64,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct ColorChain {
    ops: Vec<Op>,
    opaque: bool,
}

impl ColorChain {
    pub fn new(from: ColorDesc, to: ColorDesc) -> Result<ColorChain, Unsupported> {
        Self::with_hdr(from, to, Hdr::default())
    }

    pub fn with_hdr(from: ColorDesc, to: ColorDesc, hdr: Hdr) -> Result<ColorChain, Unsupported> {
        let ops = if to == ColorDesc::WORKING {
            to_working(from, hdr)
        } else if from == ColorDesc::WORKING {
            from_working(to)
        } else {
            None
        };
        Ok(ColorChain {
            ops: ops.ok_or(Unsupported { from, to })?,
            opaque: from.alpha == Alpha::Opaque,
        })
    }

    pub fn evaluate(&self, [r, g, b, a]: [f64; 4]) -> [f64; 4] {
        let mut rgb = [r, g, b];
        let mut a = if self.opaque { 1.0 } else { a };
        for op in &self.ops {
            match *op {
                Op::Affine { matrix, offset } => {
                    rgb = apply(matrix, rgb);
                    for (v, add) in rgb.iter_mut().zip(offset) {
                        *v += add;
                    }
                }
                Op::Power(exponent) => rgb = rgb.map(|v| v.powf(exponent)),
                Op::PqEotf => rgb = rgb.map(hdr::pq),
                Op::HlgInverseOetf => rgb = rgb.map(hdr::hlg),
                Op::HlgOotf => rgb = hdr::ootf(rgb),
                Op::Scale(scale) => rgb = rgb.map(|v| v * scale),
                Op::Gain(ref curve) => {
                    let gain = curve.gain(rgb[0].max(rgb[1]).max(rgb[2])).exp2();
                    rgb = rgb.map(|v| v * gain);
                }
                Op::SrgbEncode => rgb = rgb.map(hdr::srgb),
                Op::Clamp => rgb = rgb.map(|v| v.clamp(0.0, 1.0)),
                Op::Premultiply => rgb = rgb.map(|v| v * a),
                Op::Quantize { levels } => {
                    let nearest = |v: f64| (v * levels + 0.5).floor() / levels;
                    rgb = rgb.map(nearest);
                    a = nearest(a);
                }
            }
        }
        let [r, g, b] = rgb;
        [r, g, b, a]
    }

    /// The chain as `fn <name>(c: vec4f) -> vec4f`. Everything it needs is inside
    /// the function, so several chains can share a module.
    pub fn wgsl(&self, name: &str) -> String {
        let vec3 = |v: [f64; 3]| format!("vec3f({})", v.map(literal).join(", "));
        let mut body = String::from("    var rgb = c.rgb;\n");
        body += if self.opaque {
            "    var a = 1.0;\n"
        } else {
            "    var a = c.a;\n"
        };
        for op in &self.ops {
            body += &match *op {
                Op::Affine { matrix: m, offset } => {
                    let columns = [0, 1, 2].map(|c| vec3([m[0][c], m[1][c], m[2][c]]));
                    let columns = columns.join(", ");
                    format!("    rgb = mat3x3f({columns}) * rgb + {};\n", vec3(offset))
                }
                Op::Power(exponent) => {
                    format!("    rgb = pow(rgb, vec3f({}));\n", literal(exponent))
                }
                Op::PqEotf => hdr::pq_wgsl(),
                Op::HlgInverseOetf => hdr::hlg_wgsl(),
                Op::HlgOotf => hdr::ootf_wgsl(),
                Op::Scale(scale) => format!("    rgb *= {};\n", literal(scale)),
                Op::Gain(ref curve) => curve.wgsl(),
                Op::SrgbEncode => hdr::srgb_wgsl(),
                Op::Clamp => "    rgb = saturate(rgb);\n".into(),
                Op::Premultiply => "    rgb *= a;\n".into(),
                Op::Quantize { levels } => {
                    let n = literal(levels);
                    format!(
                        "    rgb = floor(rgb * {n} + 0.5) / {n};\n    a = floor(a * {n} + 0.5) / {n};\n"
                    )
                }
            };
        }
        format!("fn {name}(c: vec4f) -> vec4f {{\n{body}    return vec4f(rgb, a);\n}}\n")
    }
}

/// The shortest text that reads back as the nearest f32.
fn literal(v: f64) -> String {
    format!("{:?}", v as f32)
}

/// Every SDR transfer enters as its coded values: an sRGB still and a BT.709
/// video keep the look they have always had here, with no curve between them.
fn to_working(from: ColorDesc, hdr: Hdr) -> Option<Vec<Op>> {
    let mut ops = vec![];
    match from.encoding {
        Encoding::YCbCr(matrix) if from.alpha == Alpha::Opaque => {
            let bits = from.bits.filter(|bits| matches!(bits, 8 | 10))?;
            ops.push(decode_ycbcr(matrix, bits, from.full_range));
        }
        Encoding::Rgb if from.full_range => {}
        _ => return None,
    }
    ops.push(Op::Clamp);
    let gamut = primaries_to_bt709(from.primaries);
    let peak = match from.transfer {
        Transfer::Pq => {
            ops.push(Op::PqEotf);
            Some(hdr::PQ_PEAK)
        }
        Transfer::Hlg => {
            ops.extend([Op::HlgInverseOetf, Op::HlgOotf]);
            Some(hdr::HLG_PEAK)
        }
        Transfer::Srgb | Transfer::Bt1886 => None,
    };
    if let Some(peak) = peak {
        if from.encoding == Encoding::Rgb {
            return None;
        }
        ops.push(Op::Scale(peak / hdr.reference_white));
        if hdr.content_peak > hdr.reference_white {
            ops.push(Op::Gain(Box::new(hdr::Curve::new(hdr))));
        }
        if let Some(matrix) = gamut {
            ops.push(Op::Affine {
                matrix,
                offset: [0.; 3],
            });
        }
        ops.extend([Op::Clamp, Op::SrgbEncode]);
    } else if let Some(matrix) = gamut {
        if from.alpha == Alpha::Premultiplied {
            return None;
        }
        let offset = [0.0; 3];
        ops.extend([
            Op::Power(DISPLAY_GAMMA),
            Op::Affine { matrix, offset },
            Op::Clamp,
            Op::Power(1.0 / DISPLAY_GAMMA),
        ]);
    }
    if from.alpha == Alpha::Straight {
        ops.push(Op::Premultiply);
    }
    Some(ops)
}

fn from_working(to: ColorDesc) -> Option<Vec<Op>> {
    let eight_bit = ColorDesc::RGBA8_PREMULTIPLIED;
    (to == eight_bit).then(|| vec![Op::Clamp, Op::Quantize { levels: 255.0 }])
}

/// Code values to R'G'B' (H.273 equations 20 to 31). Limited range scales with
/// the bit depth; full range spans every code, so 10-bit white is 1023, not 1020.
fn decode_ycbcr(matrix: Matrix, bits: u8, full_range: bool) -> Op {
    let step = f64::from(1u32 << (bits - 8));
    let (y_off, y_scale, c_scale) = if full_range {
        let max = 256.0 * step - 1.0;
        (0.0, max, max)
    } else {
        let (y_off, y_scale, c_scale) = norm_consts(false);
        (y_off * step, y_scale * step, c_scale * step)
    };
    let [cr_r, cb_g, cr_g, cb_b] = inverse_coef(matrix.coef());
    let y = 1.0 / y_scale;
    let matrix = [
        [y, 0.0, cr_r / c_scale],
        [y, -cb_g / c_scale, -cr_g / c_scale],
        [y, cb_b / c_scale, 0.0],
    ];
    let zero = apply(matrix, [y_off, 128.0 * step, 128.0 * step]);
    Op::Affine {
        matrix,
        offset: zero.map(|v| -v),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn video(matrix: Matrix, primaries: Primaries, bits: u8, full_range: bool) -> ColorDesc {
        ColorDesc {
            primaries,
            transfer: Transfer::Bt1886,
            encoding: Encoding::YCbCr(matrix),
            full_range,
            bits: Some(bits),
            alpha: Alpha::Opaque,
        }
    }

    fn close(got: [f64; 4], want: [f64; 4], tolerance: f64) -> bool {
        got.iter()
            .zip(want)
            .all(|(g, w)| (g - w).abs() <= tolerance)
    }

    #[test]
    fn every_golden_colour_converts_at_both_bit_depths() {
        let golden: Value = serde_json::from_str(include_str!(
            "../../../src/renderer/render/yuv/colourConversionGolden.fixture.json"
        ))
        .unwrap();
        let mut depths = std::collections::BTreeSet::new();
        for case in golden["conversions"].as_array().unwrap() {
            let triple = |key: &str| [0, 1, 2].map(|i| case[key][i].as_f64().unwrap());
            let bits = case["bits"].as_u64().unwrap() as u8;
            depths.insert(bits);
            let from = video(
                Matrix::parse(case["matrix"].as_str().unwrap()).unwrap(),
                Primaries::parse(case["primaries"].as_str().unwrap()).unwrap(),
                bits,
                case["fullRange"].as_bool().unwrap(),
            );
            let [y, cb, cr] = triple("codes");
            let [r, g, b] = triple("rgb");
            let got = ColorChain::new(from, ColorDesc::WORKING)
                .unwrap()
                .evaluate([y, cb, cr, 0.0]);
            assert!(close(got, [r, g, b, 1.0], 1e-9), "{}: {got:?}", case["id"]);
        }
        assert_eq!(depths.into_iter().collect::<Vec<_>>(), [8, 10]);
    }

    #[test]
    fn black_and_white_codes_reach_exactly_zero_and_one_in_either_range() {
        for (bits, full_range, black, white) in [
            (8, false, 16.0, 235.0),
            (8, true, 0.0, 255.0),
            (10, false, 64.0, 940.0),
            (10, true, 0.0, 1023.0),
        ] {
            let grey = f64::from(1u32 << (bits - 1));
            let from = video(Matrix::Bt709, Primaries::Bt709, bits, full_range);
            let chain = ColorChain::new(from, ColorDesc::WORKING).unwrap();
            for (code, level) in [(black, 0.0), (white, 1.0)] {
                let got = chain.evaluate([code, grey, grey, 1.0]);
                let want = [level, level, level, 1.0];
                assert!(
                    close(got, want, 1e-12),
                    "{bits} bits, full {full_range}: {got:?}"
                );
            }
        }
    }

    #[test]
    fn a_still_is_premultiplied_and_keeps_its_coded_values() {
        let still = ColorDesc {
            transfer: Transfer::Srgb,
            bits: Some(8),
            alpha: Alpha::Straight,
            ..ColorDesc::WORKING
        };
        let chain = ColorChain::new(still, ColorDesc::WORKING).unwrap();
        assert_eq!(
            chain.evaluate([1.0, 0.5, 0.25, 0.5]),
            [0.5, 0.25, 0.125, 0.5]
        );
    }

    #[test]
    fn eight_bit_output_rounds_colour_and_alpha_to_the_nearest_code() {
        let eight = ColorDesc {
            bits: Some(8),
            ..ColorDesc::WORKING
        };
        let chain = ColorChain::new(ColorDesc::WORKING, eight).unwrap();
        let codes = |v: f64| v / 255.0;
        let got = chain.evaluate([codes(10.4), codes(10.6), 1.2, codes(99.6)]);
        assert_eq!(got, [codes(10.0), codes(11.0), 1.0, codes(100.0)]);
    }

    #[test]
    fn working_to_working_keeps_steps_finer_than_eight_bits() {
        let chain = ColorChain::new(ColorDesc::WORKING, ColorDesc::WORKING).unwrap();
        let fine = [0.5001, 0.5002, 0.5003, 0.9];
        assert_eq!(chain.evaluate(fine), fine);
    }

    #[test]
    fn a_pair_without_a_conversion_is_refused_with_both_sides() {
        let working = ColorDesc::WORKING;
        let bt709 = video(Matrix::Bt709, Primaries::Bt709, 8, false);
        for (from, to) in [
            (
                ColorDesc {
                    transfer: Transfer::Pq,
                    ..ColorDesc::SRGB_STRAIGHT
                },
                working,
            ),
            (
                ColorDesc {
                    transfer: Transfer::Hlg,
                    ..ColorDesc::SRGB_STRAIGHT
                },
                working,
            ),
            (
                ColorDesc {
                    bits: Some(12),
                    ..bt709
                },
                working,
            ),
            (
                ColorDesc {
                    bits: None,
                    ..bt709
                },
                working,
            ),
            (
                ColorDesc {
                    alpha: Alpha::Straight,
                    ..bt709
                },
                working,
            ),
            (
                ColorDesc {
                    full_range: false,
                    ..working
                },
                working,
            ),
            // Gamut conversion is defined on colour that is not premultiplied.
            (
                ColorDesc {
                    primaries: Primaries::Bt2020,
                    ..working
                },
                working,
            ),
            (
                working,
                ColorDesc {
                    transfer: Transfer::Pq,
                    ..working
                },
            ),
            (
                working,
                ColorDesc {
                    primaries: Primaries::Bt2020,
                    ..working
                },
            ),
            (
                working,
                ColorDesc {
                    bits: Some(10),
                    ..working
                },
            ),
            (
                working,
                ColorDesc {
                    alpha: Alpha::Straight,
                    ..working
                },
            ),
            (working, bt709),
            (bt709, bt709),
        ] {
            assert_eq!(ColorChain::new(from, to), Err(Unsupported { from, to }));
        }
    }
}
