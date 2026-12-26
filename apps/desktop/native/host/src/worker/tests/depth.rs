use super::*;
use weftcut_color::{Alpha, ColorChain, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_media::software::{PlaneColor, SwOutFormat, SwVideoStream, TINY_H264, TINY_HEVC10};

fn main10(full: bool) -> Stage {
    let mut s = stage(1, 1);
    let root = &mut s.project["compositions"]["timeline"];
    root["width"] = 192.into();
    root["height"] = 144.into();
    root["tracks"][0]["layers"][0]["params"]["opacity"]["value"] = 1.into();
    let v = &mut s.project["media_pool"]["item0"]["metadata"]["video"];
    v["pix_fmt"] = "yuv420p10le".into();
    v["color_range"] = (if full { "pc" } else { "tv" }).into();
    v["color_matrix"] = "bt2020nc".into();
    v["color_primaries"] = "bt2020".into();
    v["color_transfer"] = "bt2020-10".into();
    s.paths.insert("item0".into(), TINY_HEVC10.into());
    s.policy.decode_ahead = true;
    s
}

fn assert_quote(plan: &Planned) {
    for slot in &plan.slots {
        assert_eq!(slot.source_kind, SourceKind::Planes);
        assert_eq!(
            slot.input_bytes,
            U(192 * 144 * (weftcut_video::WORKING_BYTES + 2 * 3))
        );
    }
}

#[test]
fn ten_bit_slots_include_upload_working_and_successor_on_every_copy_lane() {
    let (mut app, rx) = real(Mode::Inspection);
    let lanes = ["sw", "nvdec", "vaapi", "videotoolbox"];
    let mut s = stage(1, lanes.len());
    s.policy.decode_ahead = true;
    for (i, lane) in lanes.iter().enumerate() {
        let item = &mut s.project["media_pool"][format!("item{i}")];
        item["decode_path"] = serde_json::json!({"lane":lane,"device":"node"});
        item["metadata"]["video"]["pix_fmt"] = "yuv422p10le".into();
    }
    app.send(s);
    let Message::Planned(p) = app.next(Kind::Planned).message else {
        panic!()
    };
    assert_eq!(p.slots.len(), lanes.len());
    assert_eq!(
        p.clips.iter().map(|c| &c.decode_path).collect::<Vec<_>>(),
        [
            &DecodePath::Sw,
            &DecodePath::Nvdec,
            &DecodePath::Vaapi {
                device: "node".into()
            },
            &DecodePath::Videotoolbox
        ]
    );
    assert_quote(&p);
    app.send(app.grant(&p));
    app.next(Kind::Ready);
    supplied::park(&mut app, p.scope);
    done(app, rx);
}

#[test]
fn main10_wide_gamut_picture_matches_the_f64_chain_at_both_ranges() {
    check_decoded(
        TINY_HEVC10,
        "bt2020-10",
        Transfer::Bt1886,
        SwOutFormat::I420p10,
    );
}

/// From native/media/tests/fixtures with the bundled ffmpeg on PATH:
/// ```sh
/// for trc in smpte2084 arib-std-b67; do
///   python3 - "$trc" <<'PY' | ffmpeg -y -loglevel error -f rawvideo -pix_fmt yuv420p10le -s 192x144 -r 2 \
///     -color_primaries bt2020 -colorspace bt2020nc -color_trc "$trc" -color_range tv -i - \
///     -c:v libx265 -profile:v main10 -x265-params lossless=1:info=0:pools=1:log-level=error:colorprim=bt2020:transfer=${trc}:colormatrix=bt2020nc \
///     -tag:v hvc1 "tiny_$trc.mp4"
/// import struct, sys
/// grey = [(64 + 876*i//15, 512, 512) for i in range(16)]
/// pq = sys.argv[1] == 'smpte2084'
/// colour = []
/// for level in ((0.45, 0.70) if pq else (0.50, 0.93)):
///     for mask in ((1, 2, 4, 6, 5, 3) if pq else (1, 2, 4)):
///         r, g, b = (level if mask & bit else 0 for bit in (1, 2, 4))
///         y = 0.2627*r + 0.678*g + 0.0593*b
///         colour.append((64+876*y, 512+448*(b-y)/0.9407, 512+448*(r-y)/0.7373))
/// frame = b''
/// for plane, scale in enumerate((1, 2, 2)):
///     for row in (grey, colour):
///         line = b''.join(struct.pack('<H', round(p[plane])) * (192//scale//len(row)) for p in row)
///         frame += line * (72//scale)
/// sys.stdout.buffer.write(frame * 4)
/// PY
/// done
/// ```
const HDR_RAMPS: [(&str, &str, Transfer); 2] = [
    (
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../media/tests/fixtures/tiny_smpte2084.mp4"
        ),
        "smpte2084",
        Transfer::Pq,
    ),
    (
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../media/tests/fixtures/tiny_arib-std-b67.mp4"
        ),
        "arib-std-b67",
        Transfer::Hlg,
    ),
];

#[test]
fn hdr_decoded_planes_match_the_f64_chain_at_both_ranges() {
    for (path, tag, transfer) in HDR_RAMPS {
        check_decoded(path, tag, transfer, SwOutFormat::I420p10);
    }
    check_decoded(TINY_H264, "smpte2084", Transfer::Pq, SwOutFormat::Nv12);
}

fn main10_codes(data: &[u8], i: usize) -> [f64; 3] {
    let area = 192 * 144;
    let c = i / 192 / 2 * 96 + i % 192 / 2;
    let codes = data.as_chunks::<2>().0;
    [i, area + c, area + c + area / 4].map(|j| f64::from(u16::from_le_bytes(codes[j])))
}

// The 8-bit copy rounds to half a code either way. Allow a further half
// upward in conversion and a full code downward for the R'/B' offset seen
// on neutrals. The channels share a gain, so vary them independently.
fn browser_corners([y, cb, cr]: [f64; 3]) -> [[f64; 3]; 8] {
    let coef = Matrix::Bt2020Ncl.coef();
    std::array::from_fn(|corner| {
        let [r, g, b] = [1, 2, 4].map(|bit| [-1.5, 1.0][usize::from(corner & bit != 0)] / 255.);
        // Apply the R'G'B' offsets as fractional limited-range Main 10
        // codes so the same chain performs the domain clamp and tone map.
        let dy = coef.kr * r + (1. - coef.kr - coef.kb) * g + coef.kb * b;
        [
            y + 876. * dy,
            cb + 448. * (b - dy) / (1. - coef.kb),
            cr + 448. * (r - dy) / (1. - coef.kr),
        ]
    })
}

#[test]
fn hdr_ramp_pins_the_operator_and_browser_bounds_on_decoded_bands() {
    let mut ramp = serde_json::json!({});
    let output = ColorChain::new(ColorDesc::WORKING, ColorDesc::RGBA8_PREMULTIPLIED).unwrap();
    for (path, tag, transfer) in HDR_RAMPS {
        let mut sw =
            SwVideoStream::open_with_format(path, SwOutFormat::I420p10, PlaneColor::BT709_LIMITED)
                .unwrap();
        let first = sw.next_frame().unwrap().unwrap();
        let input = ColorChain::new(video_desc(transfer, 10, false), ColorDesc::WORKING).unwrap();
        let display = |[y, u, v]: [f64; 3]| {
            let [r, g, b, _] = output.evaluate(input.evaluate([y, u, v, 1.]));
            [r, g, b].map(|v| (v * 255.).round() as u8)
        };
        let row = |top: usize, count: usize| {
            let width = 192 / count;
            (0..count)
                .map(|band| {
                    let start = top * 192 + band * width;
                    let codes = main10_codes(&first.data, start);
                    for y in 0..72 {
                        for x in 0..width {
                            assert_eq!(main10_codes(&first.data, start + y * 192 + x), codes);
                        }
                    }
                    let corners = browser_corners(codes).map(display);
                    let lower = [0, 1, 2].map(|c| corners.iter().map(|p| p[c]).min().unwrap());
                    let upper = [0, 1, 2].map(|c| corners.iter().map(|p| p[c]).max().unwrap());
                    serde_json::json!({"rgb": display(codes), "lower": lower, "upper": upper})
                })
                .collect::<Vec<_>>()
        };
        ramp[tag] = serde_json::json!({"grey": row(0, 16), "colour": row(72, if transfer == Transfer::Pq { 12 } else { 6 })});
    }
    let expected: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../media/tests/fixtures/hdr-ramp.json"
    ))
    .unwrap();
    assert_eq!(ramp, expected, "{ramp}");
}

fn video_desc(transfer: Transfer, bits: u8, full_range: bool) -> ColorDesc {
    ColorDesc {
        encoding: Encoding::YCbCr(Matrix::Bt2020Ncl),
        primaries: Primaries::Bt2020,
        full_range,
        bits: Some(bits),
        alpha: Alpha::Opaque,
        transfer,
    }
}

fn check_decoded(path: &str, tag: &str, transfer: Transfer, format: SwOutFormat) {
    let mut sw = SwVideoStream::open_with_format(path, format, PlaneColor::BT709_LIMITED).unwrap();
    let first = sw.next_frame().unwrap().unwrap();
    let area = 192 * 144;
    let (bits, pix_fmt) = match format {
        SwOutFormat::Nv12 => (8, "yuv420p"),
        SwOutFormat::I420p10 => (10, "yuv420p10le"),
    };
    for full in [false, true] {
        let mut stage = main10(full);
        let v = &mut stage.project["media_pool"]["item0"]["metadata"]["video"];
        v["color_transfer"] = tag.into();
        v["pix_fmt"] = pix_fmt.into();
        stage.paths.insert("item0".into(), path.into());
        let (bytes, pts) = render(&stage, 0);
        assert_eq!(pts, Some(first.pts_us));
        let from = video_desc(transfer, bits, full);
        let input = ColorChain::new(from, ColorDesc::WORKING).unwrap();
        let output = ColorChain::new(ColorDesc::WORKING, ColorDesc::RGBA8_PREMULTIPLIED).unwrap();
        assert_eq!(bytes.len(), area * 4);
        for (i, pixel) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let [y, u, v] = if bits == 8 {
                let c = i / 192 / 2 * 96 + i % 192 / 2;
                [i, area + 2 * c, area + 2 * c + 1].map(|j| f64::from(first.data[j]))
            } else {
                main10_codes(&first.data, i)
            };
            let rgba = output.evaluate(input.evaluate([y, u, v, 1.]));
            for (&value, want) in pixel.iter().zip(rgba) {
                assert!(
                    (f64::from(value) - want * 255.).abs() <= 1.,
                    "{tag} {bits} bits full={full} pixel {i}: {pixel:?} vs {rgba:?}"
                );
            }
        }
    }
}

#[cfg(windows)]
#[test]
fn d3d11va_main10_planes_feed_a_shared_viewer() {
    let (mut app, rx) = start(
        support::shared::config(Mode::Viewer),
        Arc::new(DecoderFactory::default()),
    );
    let mut s = main10(false);
    let expected = reference(&s);
    s.delivery = Delivery::SharedD3d11;
    s.require_hardware = true;
    s.project["media_pool"]["item0"]["decode_path"]["lane"] = "d3d11va".into();
    let Some(p) = app.shared_plan(s) else {
        return done(app, rx);
    };
    assert_eq!(p.clips[0].decode_path, DecodePath::D3d11va);
    assert_eq!(p.slots.len(), 1);
    assert_quote(&p);
    let (g, pool) = app.shared_grant(&p, 1);
    app.send(g);
    app.shared_ready(&p);
    app.send(observe(p.scope, 1));
    let pic = app.shared_picture();
    let actual = pool.read(pic.publication.output);
    assert!(actual == expected);
    app.send(release(p.scope, pic.publication));
    supplied::park(&mut app, p.scope);
    done(app, rx);
}
