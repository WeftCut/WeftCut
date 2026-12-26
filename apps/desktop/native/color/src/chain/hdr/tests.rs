use super::super::{Op, Transfer};
use super::*;
use crate::{apply, invert, primaries_to_bt709, Alpha, ColorChain, ColorDesc, Encoding, Primaries};

fn desc(transfer: Transfer) -> ColorDesc {
    ColorDesc {
        primaries: Primaries::Bt2020,
        encoding: Encoding::YCbCr(Matrix::Bt2020Ncl),
        transfer,
        full_range: false,
        bits: Some(10),
        alpha: Alpha::Opaque,
    }
}

fn near(actual: f64, expected: f64) {
    assert!((actual - expected).abs() < 1e-10, "{actual} vs {expected}");
}

fn linear(v: f64) -> f64 {
    assert!((0. ..=1.).contains(&v), "{v}");
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

// Forward transfers and YCbCr encoding let us ask the chain about light levels
// between integer codes, including exactly the knee and each Bézier sample.
fn encode(transfer: Transfer, nits: [f64; 3]) -> [f64; 4] {
    let [r, g, b] = match transfer {
        Transfer::Pq => nits.map(|v| {
            let y = (v / 10000.).powf(0.1593017578125);
            ((0.8359375 + 18.8515625 * y) / (1. + 18.6875 * y)).powf(78.84375)
        }),
        Transfer::Hlg => {
            let [r, g, b] = nits;
            let y = (0.2627 * r + 0.678 * g + 0.0593 * b) / 1000.;
            nits.map(|v| {
                let e = v / 1000. / y.powf(1. / 6.);
                if e <= 1. / 12. {
                    (3. * e).sqrt()
                } else {
                    0.17883277 * (12. * e - 0.28466892).ln() + 0.55991073
                }
            })
        }
        _ => unreachable!(),
    };
    let y = 0.2627 * r + 0.678 * g + 0.0593 * b;
    [
        64. + 876. * y,
        512. + 448. * (b - y) / 0.9407,
        512. + 448. * (r - y) / 0.7373,
        0.,
    ]
}

fn grey(chain: &ColorChain, transfer: Transfer, nits: f64) -> f64 {
    let [r, g, b, a] = chain.evaluate(encode(transfer, [nits; 3]));
    near(a, 1.);
    near(r, g);
    near(g, b);
    linear(g)
}

#[test]
fn reference_white_and_peak_control_the_whole_chain() {
    let default = Hdr::default();
    assert_eq!(
        default,
        Hdr {
            reference_white: 203.,
            content_peak: 1000.
        }
    );
    for transfer in [Transfer::Pq, Transfer::Hlg] {
        let build = |hdr| ColorChain::with_hdr(desc(transfer), ColorDesc::WORKING, hdr).unwrap();
        let chain = ColorChain::new(desc(transfer), ColorDesc::WORKING).unwrap();
        assert_eq!(chain, build(default));
        assert_eq!(chain.evaluate([64., 512., 512., 0.]), [0., 0., 0., 1.]);
        for nits in [0.01, 0.5, 1., 50., 203.] {
            near(grey(&chain, transfer, nits), nits / 406.);
        }
        for nits in [1000., 1500., 10000.] {
            near(grey(&chain, transfer, nits), 1.);
        }
        for peak in [100., 203.] {
            let plain = build(Hdr {
                content_peak: peak,
                ..default
            });
            assert!(!plain.ops.iter().any(|op| matches!(op, Op::Gain(_))));
            near(grey(&plain, transfer, 50.), 50. / 203.);
            near(grey(&plain, transfer, 203.), 1.);
        }
        let other = build(Hdr {
            reference_white: 100.,
            content_peak: 200.,
        });
        near(
            grey(&other, transfer, 100.),
            1. - 0.5 / (1000_f64 / 203.).log2(),
        );
        near(grey(&other, transfer, 200.), 1.);
    }
}

#[test]
fn bezier_values_tangents_and_hermite_intervals_follow_the_linear_curve() {
    for peak in [1000., 4000.] {
        let hdr = Hdr {
            content_peak: peak,
            ..Hdr::default()
        };
        let curve = Curve::new(hdr);
        let pq = ColorChain::with_hdr(desc(Transfer::Pq), ColorDesc::WORKING, hdr).unwrap();
        let hlg = ColorChain::with_hdr(desc(Transfer::Hlg), ColorDesc::WORKING, hdr).unwrap();
        let knots: [[f64; 3]; 8] = std::array::from_fn(|i| {
            let t = i as f64 / 7.;
            let end = peak / 203.;
            let x = (1. - t).powi(2) + 2. * (1. - t) * t * 1.65 + end * t * t;
            let y = 0.5 * (1. - t).powi(2) + 2. * (1. - t) * t * 0.825 + t * t;
            let dx = 1.3 + 2. * (end - 2.3) * t;
            let dy = 0.65 - 0.3 * t;
            [x, y.log2() - x.log2(), (dy / y - dx / x) / dx / LN_2]
        });
        for (actual, expected) in curve.0.into_iter().zip(knots) {
            for (a, b) in actual.into_iter().zip(expected) {
                near(a, b);
            }
            let [x, y, _] = expected;
            for adjacent in [x.next_down(), x, x.next_up()] {
                near(curve.gain(adjacent), y);
            }
        }
        let mut last = 0.;
        for &[[a, b, c], [d, e, f]] in knots.array_windows() {
            for i in 0..=64 {
                let t = f64::from(i) / 64.;
                let x = a + t * (d - a);
                let gain = (2. * t.powi(3) - 3. * t * t + 1.) * b
                    + (t.powi(3) - 2. * t * t + t) * (d - a) * c
                    + (3. * t * t - 2. * t.powi(3)) * e
                    + (t.powi(3) - t * t) * (d - a) * f;
                let y = x * gain.exp2();
                let actual = grey(&pq, Transfer::Pq, x * 203.);
                near(actual, y);
                if peak == 1000. {
                    near(grey(&hlg, Transfer::Hlg, x * 203.), y);
                }
                assert!(actual >= last - 1e-12);
                last = actual;
            }
        }
    }
}

#[test]
fn gain_preserves_linear_channel_ratios_before_gamut_clipping() {
    let gamut = primaries_to_bt709(Primaries::Bt2020).unwrap();
    for transfer in [Transfer::Pq, Transfer::Hlg] {
        let chain = ColorChain::new(desc(transfer), ColorDesc::WORKING).unwrap();
        for nits in [
            [330., 260., 200.],
            [250., 330., 220.],
            [220., 260., 330.],
            [90., 70., 15.],
        ] {
            let [r, g, b, a] = chain.evaluate(encode(transfer, nits));
            near(a, 1.);
            let shown = [r, g, b].map(linear);
            assert!(shown.iter().all(|&v| v > 0. && v < 1.));
            let restored = apply(invert(gamut), shown);
            let peak = nits.into_iter().fold(0., f64::max);
            let gain = Curve::new(Hdr::default()).gain(peak / 203.).exp2();
            for (after, before) in restored.into_iter().zip(nits) {
                near(after / before, gain / 203.);
            }
        }
        let [r, g, b, _] = chain.evaluate(encode(transfer, [990., 5., 5.]));
        near(r, 1.);
        near(g, 0.);
        near(b, 0.);
    }
}

#[test]
fn piecewise_transfers_use_the_linear_segment_at_each_break() {
    assert_eq!(hlg(0.5), 1. / 12.);
    assert_eq!(srgb(0.0031308), 12.92 * 0.0031308);
    assert_eq!(pq(0.), 0.);
    assert_eq!(pq(1.), 1.);
}

#[test]
fn constant_shadow_gain_and_highlight_cap_apply_outside_the_knots() {
    let curve = Curve::new(Hdr::default());
    for x in [0., 0.1, 0.5, 1.] {
        assert_eq!(curve.gain(x).exp2(), 0.5);
    }
    for x in [1000. / 203., 10., 10000. / 203.] {
        near(x * curve.gain(x).exp2(), 1.);
    }
}
