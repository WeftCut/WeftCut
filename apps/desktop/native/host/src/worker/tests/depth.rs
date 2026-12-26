use super::*;
use weftcut_color::{Alpha, ColorChain, ColorDesc, Encoding, Matrix, Primaries, Transfer};
use weftcut_media::software::{PlaneColor, SwOutFormat, SwVideoStream, TINY_HEVC10};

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
    let mut sw = SwVideoStream::open_with_format(
        TINY_HEVC10,
        SwOutFormat::I420p10,
        PlaneColor::BT709_LIMITED,
    )
    .unwrap();
    let first = sw.next_frame().unwrap().unwrap();
    let codes = first.data.as_chunks::<2>().0;
    let sample = |i: usize| f64::from(u16::from_le_bytes(codes[i]));
    for full in [false, true] {
        let (bytes, pts) = render(&main10(full), 0);
        assert_eq!(pts, Some(first.pts_us));
        let from = ColorDesc {
            encoding: Encoding::YCbCr(Matrix::Bt2020Ncl),
            primaries: Primaries::Bt2020,
            full_range: full,
            bits: Some(10),
            alpha: Alpha::Opaque,
            transfer: Transfer::Bt1886,
        };
        let input = ColorChain::new(from, ColorDesc::WORKING).unwrap();
        let output = ColorChain::new(ColorDesc::WORKING, ColorDesc::RGBA8_PREMULTIPLIED).unwrap();
        let area = 192 * 144;
        assert_eq!(bytes.len(), area * 4);
        for (i, pixel) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let c = area + i / 192 / 2 * 96 + i % 192 / 2;
            let rgba =
                output.evaluate(input.evaluate([sample(i), sample(c), sample(c + area / 4), 1.]));
            for (&value, want) in pixel.iter().zip(rgba) {
                assert!(
                    (f64::from(value) - want * 255.).abs() <= 1.,
                    "full={full} pixel {i}: {pixel:?} vs {rgba:?}"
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
        Arc::new(DecoderFactory::new(1).unwrap()),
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
