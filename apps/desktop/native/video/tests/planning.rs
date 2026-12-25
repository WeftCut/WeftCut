use weftcut_video::{description::*, PlanError, Snapshot};

fn exact(n: i64, d: i64) -> Exact {
    Exact::new(n, d).unwrap()
}

fn video() -> SceneDescription {
    weftcut_project::describe(
        &serde_json::from_str(include_str!("snapshot.json")).unwrap(),
        &Default::default(),
        |id| Ok(id.into()),
    )
    .unwrap()
}

fn layer<'a>(s: &'a mut SceneDescription, id: &str) -> &'a mut Layer {
    &mut s.compositions.get_mut(id).unwrap().tracks[0].layers[0]
}

fn clip(l: &mut Layer) -> (&mut ContentTime, &mut Transform) {
    let LayerInput::VideoClip {
        time, transform, ..
    } = &mut l.input
    else {
        panic!()
    };
    (time, transform)
}

fn group(id: &str, child: &str, transform: Transform) -> Layer {
    Layer {
        effects: vec![],
        id: id.into(),
        interval: 0..1_000_000,
        input: LayerInput::NestedComposition {
            composition: child.into(),
            time: ContentTime {
                source_in: Exact::ZERO,
                source_out: exact(1_000_000, 1),
                rate: Exact::ONE,
            },
            transform,
        },
    }
}

fn nested() -> SceneDescription {
    let mut s = video();
    let transform = clip(layer(&mut s, "timeline")).1.clone();
    s.compositions.insert(
        "child".into(),
        video().compositions.remove("timeline").unwrap(),
    );
    *layer(&mut s, "timeline") = group("group", "child", transform);
    s
}

fn parent(s: &mut SceneDescription) -> &mut ContentTime {
    let LayerInput::NestedComposition { time, .. } = &mut layer(s, "timeline").input else {
        panic!()
    };
    time
}

#[test]
fn last_reachable_frame_decides_the_window_and_all_samplers_snap_together() {
    for (rate, last) in [((30, 1), 466_667), ((30_000, 1001), 467_133)] {
        let mut s = video();
        s.compositions.get_mut("timeline").unwrap().frame_rate = rate;
        clip(layer(&mut s, "timeline")).0.source_out = exact(499_999, 1);
        let p = Snapshot::new(&s).expect("every presentation fits");
        let c = &p.clips()[0];
        assert_eq!(c.source_us(last), Some(last));
        for t in [
            i64::MIN,
            -1,
            last,
            last + 1,
            499_999,
            500_000,
            2_000_000,
            i64::MAX,
        ] {
            let want = (0..2_000_000)
                .contains(&t)
                .then(|| p.grid().nearest(t).position_us)
                .filter(|&t| t < 500_000);
            assert_eq!(c.source_us(t), want, "{t}");
            assert_eq!(p.active(t).next().map(|a| a.2), want);
            assert_eq!(
                p.passes(t).iter().any(|pass| !pass.draws.is_empty()),
                want.is_some()
            );
        }
        clip(layer(&mut s, "timeline")).0.source_out = exact(2 * last + 1, 2);
        assert!(Snapshot::new(&s).is_ok());
        clip(layer(&mut s, "timeline")).0.source_out = exact(last, 1);
        assert!(Snapshot::new(&s).is_err());
    }
}

#[test]
fn nested_fraction_cannot_reach_or_cross_the_exclusive_end() {
    let mut s = nested();
    parent(&mut s).source_in = exact(499_999, 2);
    parent(&mut s).rate = exact(1, 2);
    let time = clip(layer(&mut s, "child")).0;
    time.rate = exact(2, 1);
    time.source_out = exact(999_999, 1);
    assert!(
        Snapshot::new(&s).is_err(),
        "500000 maps to the excluded 999999"
    );
    clip(layer(&mut s, "child")).0.source_out = exact(1_999_999, 2);
    let p = Snapshot::new(&s).unwrap();
    assert_eq!(p.active(500_000).next().unwrap().2, 999_999);
    assert!(p.active(533_333).next().is_none());
    parent(&mut s).source_out = exact(999_999, 2);
    assert!(
        Snapshot::new(&s).is_err(),
        "the placement also owns a window"
    );
}

#[test]
fn long_coprime_retime_does_not_need_a_wire_sized_product() {
    let mut s = video();
    let span = 3_600_000_000;
    s.compositions.get_mut("timeline").unwrap().duration_us = span;
    let l = layer(&mut s, "timeline");
    l.interval.end = span;
    let t = clip(l).0;
    t.rate = exact(span + 1, span);
    t.source_out = exact(span + 1, 1);
    let p = Snapshot::new(&s).expect("retime fits");
    let last = p.grid().last().position_us;
    assert_eq!(p.clips()[0].source_us(last), Some(last));
}

#[test]
fn fractions_floor_once_after_composition() {
    for (quarter, expected) in [(1, 0), (3, 1)] {
        let mut s = nested();
        parent(&mut s).source_in = exact(quarter, 4);
        let t = clip(layer(&mut s, "child")).0;
        t.source_in = exact(1, 4);
        t.rate = exact(2, 1);
        t.source_out = exact(1_000_001, 1);
        let p = Snapshot::new(&s).unwrap();
        assert_eq!(p.clips()[0].source_us(0), Some(expected));
        clip(layer(&mut s, "child")).0.source_in = exact(3, 4);
        let p = Snapshot::new(&s).unwrap();
        assert_eq!(p.clips()[0].source_us(0), Some(expected + 1));
    }
}

#[test]
fn composed_denominators_can_exceed_machine_words() {
    let mut s = nested();
    let d = 9_007_199_254_740_991;
    parent(&mut s).rate = exact(d - 1, d);
    parent(&mut s).source_in = exact(1, d - 2);
    let t = clip(layer(&mut s, "child")).0;
    t.rate = exact(d - 4, d - 3);
    t.source_in = exact(1, d - 5);
    let p = Snapshot::new(&s).expect("times are small despite the denominator");
    assert_eq!(p.clips()[0].source_us(100_000), Some(99_999));
}

#[test]
fn zero_duration_group_has_no_children_but_root_needs_a_grid() {
    let mut s = nested();
    let child = s.compositions.get_mut("child").unwrap();
    child.duration_us = 0;
    child.tracks[0].layers.clear();
    assert!(s.validate().is_ok());
    let p = Snapshot::new(&s).expect("empty child");
    assert!(p.clips().is_empty());
    assert!(p.passes(0)[0].draws.is_empty());
    s.compositions.get_mut("timeline").unwrap().duration_us = 0;
    assert!(Snapshot::new(&s).is_err());
}

fn path(nodes: usize, keys: usize) -> Position {
    let node = PathNode {
        point: (7., 9.),
        incoming: (0., 0.),
        outgoing: (0., 0.),
        cubic: false,
    };
    let progress = if keys == 0 {
        Animated::Constant(0.)
    } else {
        Animated::Keyframed(
            (0..keys)
                .map(|i| Kf {
                    t_us: i as f64,
                    value: 1.,
                    in_: (0., 0.),
                    out: (1., 1.),
                    segment: Segment::Linear,
                })
                .collect(),
            Extrapolation::default(),
        )
    };
    Position::Path {
        nodes: vec![node; nodes],
        progress,
    }
}

#[test]
fn stationary_paths_and_progress_have_independent_limits() {
    let mut s = video();
    for (nodes, keys, ok) in [
        (1, 0, true),
        (1, MAX_RESIDENT_KEYFRAMES, true),
        (MAX_NODES, 0, true),
        (MAX_NODES + 1, 0, false),
        (1, MAX_RESIDENT_KEYFRAMES + 1, false),
        (0, 0, false),
    ] {
        clip(layer(&mut s, "timeline")).1.position = path(nodes, keys);
        let result = Snapshot::new(&s);
        assert_eq!(result.is_ok(), ok, "nodes {nodes}, progress {keys}");
        if let Ok(p) = result {
            assert_eq!(p.passes(100_000)[0].draws[0].params.position, [7., 9.]);
        }
    }
}

#[test]
fn repeated_graph_is_refused_before_expanding_its_animation() {
    let mut s = video();
    let transform = clip(layer(&mut s, "timeline")).1.clone();
    for i in 0..MAX_SCHEDULED_WINDOWS.ilog2() {
        let mut comp = video().compositions.remove("timeline").unwrap();
        comp.tracks[0].layers = ["a", "b"]
            .map(|name| group(name, &s.root, transform.clone()))
            .into();
        s.root = format!("parent-{i}");
        s.compositions.insert(s.root.clone(), comp);
    }
    assert_eq!(s.validate(), Err(PlanError::Expansion));
    assert!(matches!(Snapshot::new(&s), Err(PlanError::Expansion)));
}

#[test]
fn mutated_descriptions_plan_or_report_an_error() {
    let mut seed = 0x8152_0a43_u32;
    for i in 0..256 {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let mut s = nested();
        let us = [i64::MIN, -1, 0, 1, 500_000, i64::MAX][seed as usize % 6];
        let f = [f64::NAN, f64::INFINITY, -1., 0., 1., f64::MAX][seed as usize % 6];
        let (time, tr) = clip(layer(&mut s, "child"));
        match i % 20 {
            0 => time.rate = Exact::ZERO,
            1 => time.source_in = exact(-1, 1),
            2 => time.source_out = Exact::ZERO,
            3 => tr.fade_us[0] = f,
            4 => tr.scale[1] = Animated::Constant(f),
            5 => tr.crop[1] = f as f32,
            6 => tr.opacity = Animated::Constant(f),
            7 => tr.position = path(seed as usize % (MAX_NODES + 2), 1),
            8 => tr.anchor[0] = Animated::Keyframed(vec![], Extrapolation::default()),
            9 => s.compositions.get_mut("timeline").unwrap().duration_us = us,
            10 => layer(&mut s, "child").interval.start = us,
            11 => layer(&mut s, "child").interval.end = us,
            12 => s.compositions.get_mut("timeline").unwrap().frame_rate = (seed, 1),
            13 => s.compositions.get_mut("child").unwrap().size = (seed, seed),
            14 => s.media.clear(),
            15 => s.root.clear(),
            16 => parent(&mut s).rate = exact(i64::from(seed), 1),
            17 => s
                .compositions
                .get_mut("timeline")
                .unwrap()
                .transitions
                .push(Transition {
                    from_layer: "group".into(),
                    to_layer: "group".into(),
                    duration_us: us,
                    kind: TransitionKind::Crossfade,
                }),
            18 => s.compositions.get_mut("child").unwrap().tracks.clear(),
            _ => tr.rotation_degrees = Animated::Constant(f),
        }
        match Snapshot::new(&s) {
            Ok(mut p) => {
                assert_ne!(i % 20, 8, "empty key track admitted");
                p.align_slots(&Snapshot::new(&video()).unwrap());
                for t in [us, 0, 100_000] {
                    let _ = p.passes(t);
                    for (_, _, pts) in p.active(t) {
                        assert!((0..500_000).contains(&pts));
                    }
                }
            }
            Err(e) => assert!(!e.to_string().is_empty()),
        }
    }
}

#[test]
fn deep_clocks_preserve_zero_at_the_only_reachable_frame() {
    let mut s = video();
    let (time, transform) = clip(layer(&mut s, "timeline"));
    time.source_out = Exact::ONE;
    transform.fade_us = [1., 0.];
    let t = transform.clone();
    for i in 1..MAX_CLOCK_DEPTH {
        let mut comp = video().compositions.remove("timeline").unwrap();
        let mut placement = group("child", &s.root, t.clone());
        placement.interval.end = 1;
        let LayerInput::NestedComposition { time, .. } = &mut placement.input else {
            panic!()
        };
        time.rate = exact(9_007_199_254_740_991, 1);
        comp.tracks[0].layers = vec![placement];
        s.root = format!("group-{i}");
        s.compositions.insert(s.root.clone(), comp);
    }
    let p = Snapshot::new(&s).unwrap();
    assert_eq!(p.active(0).next().unwrap().2, 0);
    assert!(p
        .passes(0)
        .iter()
        .all(|pass| pass.draws[0].params.alpha == 0.));
    let mut comp = video().compositions.remove("timeline").unwrap();
    comp.tracks[0].layers = vec![group("top", &s.root, t)];
    s.root = "top".into();
    s.compositions.insert(s.root.clone(), comp);
    assert!(matches!(Snapshot::new(&s), Err(PlanError::Depth)));
}

#[test]
fn impossible_draw_parameters_are_rejected_before_staging() {
    let mut s = video();
    for bad in [f64::MAX, f64::from(f32::MAX)] {
        clip(layer(&mut s, "timeline")).1.scale[0] = Animated::Constant(bad);
        assert!(Snapshot::new(&s).is_err(), "oversized extent {bad}");
    }
}

fn solid(id: &str, interval: std::ops::Range<i64>) -> Layer {
    Layer {
        effects: vec![],
        id: id.into(),
        interval,
        input: LayerInput::SolidColor {
            size: (3, 3),
            color: Animated::Constant(Rgba8 {
                r: 255,
                g: 0,
                b: 0,
                a: 255,
            }),
        },
    }
}

fn crossfade(from: &str, to: &str, duration_us: i64) -> Transition {
    Transition {
        from_layer: from.into(),
        to_layer: to.into(),
        duration_us,
        kind: TransitionKind::Crossfade,
    }
}

#[test]
fn transition_progress_uses_the_incoming_layer_clock_only_inside_its_window() {
    let mut s = nested();
    s.compositions.get_mut("timeline").unwrap().frame_rate = (1_000_000, 1);
    layer(&mut s, "timeline").interval = 0..100;
    parent(&mut s).rate = exact(3, 2);
    let mut incoming = group("in", "leaf", clip(layer(&mut s, "child")).1.clone());
    incoming.interval = 6..60;
    let LayerInput::NestedComposition { time, .. } = &mut incoming.input else {
        panic!()
    };
    time.rate = exact(2, 1);
    s.compositions.insert(
        "leaf".into(),
        video().compositions.remove("timeline").unwrap(),
    );
    let child = s.compositions.get_mut("child").unwrap();
    child.tracks[0].layers = vec![solid("out", 0..60), incoming];
    child.transitions = vec![crossfade("out", "in", 12)];
    let p = Snapshot::new(&s).unwrap();
    for (t, count, progress) in [
        (3, 1, None),
        (4, 1, Some(0.)),
        (6, 1, Some(0.25)),
        (10, 1, Some(0.75)),
        (12, 2, None),
        (13, 2, None),
    ] {
        let passes = p.passes(t);
        let child = &passes[passes.len() - 2];
        assert_eq!(child.draws.len(), count, "root time {t}");
        let draw = &child.draws[0];
        assert_eq!(
            draw.second.map(|_| draw.params.transition[3]),
            progress,
            "root time {t}"
        );
    }
}

#[test]
fn capture_targets_are_reusable_as_soon_as_the_outgoing_layer_ends() {
    let mut s = video();
    let c = s.compositions.get_mut("timeline").unwrap();
    c.frame_rate = (1_000_000, 1);
    c.tracks[0].layers = vec![solid("a", 0..8), solid("b", 4..20), solid("c", 8..20)];
    c.transitions = vec![crossfade("a", "b", 8), crossfade("b", "c", 8)];
    let p = Snapshot::new(&s).unwrap();
    let targets = |t, progress| {
        let passes = p.passes(t);
        let draw = &passes.last().unwrap().draws[0];
        assert!(draw.second.is_some());
        assert_eq!(draw.params.transition[3], progress);
        [passes[0].target.unwrap(), passes[1].target.unwrap()]
    };
    let first = targets(7, 3. / 8.);
    assert_eq!(targets(8, 0.), first);
    assert_eq!(targets(11, 3. / 8.), first);
    assert_eq!(p.passes(16).last().unwrap().draws.len(), 2);
}

#[test]
fn source_window_orders_one_and_two_limb_products_by_magnitude() {
    let mut s = video();
    let factor = 1_i64 << 46;
    for (rate, fits) in [(exact(factor, 1), false), (exact(1, factor), true)] {
        clip(layer(&mut s, "timeline")).0.rate = rate;
        let result = Snapshot::new(&s);
        assert_eq!(result.is_ok(), fits, "rate {rate:?}");
        if !fits {
            assert!(matches!(result, Err(PlanError::Invalid(_))));
        }
    }
}

#[test]
fn projection_selects_the_first_microsecond_reaching_each_edge() {
    let mut s = nested();
    s.compositions.get_mut("timeline").unwrap().frame_rate = (1_000_000, 1);
    layer(&mut s, "timeline").interval = 0..100;
    parent(&mut s).rate = exact(3, 2);
    for (local, root) in [(4..10, 3..7), (3..9, 2..6)] {
        layer(&mut s, "child").interval = local;
        let p = Snapshot::new(&s).unwrap();
        assert_eq!(p.clips()[0].interval, root);
        for t in [root.start - 1, root.start, root.end - 1, root.end] {
            assert_eq!(p.active(t).next().is_some(), root.contains(&t), "{t}");
        }
    }
}

#[test]
fn nesting_limit_counts_the_longest_path_through_a_shared_child() {
    for diamond in [false, true] {
        let mut s = video();
        let t = clip(layer(&mut s, "timeline")).1.clone();
        for depth in 2..=MAX_CLOCK_DEPTH + 1 {
            let mut c = video().compositions.remove("timeline").unwrap();
            let mut layers = vec![];
            if diamond && depth >= MAX_CLOCK_DEPTH {
                // Visit the shared suffix first so the longer path uses a cached depth.
                layers.push(group("shortcut", "parent-2", t.clone()));
            }
            layers.push(group("child", &s.root, t.clone()));
            c.tracks[0].layers = layers;
            s.root = format!("parent-{depth}");
            s.compositions.insert(s.root.clone(), c);
            if depth == MAX_CLOCK_DEPTH {
                assert!(Snapshot::new(&s).is_ok(), "diamond {diamond}");
            }
        }
        assert_eq!(s.validate(), Err(PlanError::Depth), "diamond {diamond}");
    }
}

#[test]
fn authored_layers_and_transitions_require_unambiguous_valid_intervals() {
    for case in [
        "duplicate",
        "self",
        "missing from",
        "missing to",
        "zero",
        "negative",
        "overhang",
    ] {
        let mut s = video();
        let c = s.compositions.get_mut("timeline").unwrap();
        c.tracks[0].layers = vec![solid("a", 0..100), solid("b", 0..100)];
        let mut tr = crossfade("a", "b", 100);
        match case {
            "duplicate" => c.tracks.push(Track {
                layers: vec![solid("a", 0..100)],
            }),
            "self" => tr.to_layer = "a".into(),
            "missing from" => tr.from_layer = "absent".into(),
            "missing to" => tr.to_layer = "absent".into(),
            "zero" => tr.duration_us = 0,
            "negative" => tr.duration_us = -1,
            "overhang" => c.tracks[0].layers[0].interval.end = c.duration_us + 1,
            _ => unreachable!(),
        }
        c.transitions.push(tr);
        assert!(matches!(s.validate(), Err(PlanError::Invalid(_))), "{case}");
    }
}

#[test]
fn negative_child_duration_and_negative_source_origin_are_invalid() {
    let mut s = nested();
    let child = s.compositions.get_mut("child").unwrap();
    child.tracks.clear();
    child.duration_us = -1;
    assert!(
        matches!(s.validate(), Err(PlanError::Invalid(_))),
        "duration"
    );
    let mut s = video();
    clip(layer(&mut s, "timeline")).0.source_in = exact(-1, 2);
    assert!(matches!(s.validate(), Err(PlanError::Invalid(_))), "origin");
}

fn key(t_us: f64, value: f64) -> Kf<f64> {
    Kf {
        t_us,
        value,
        in_: (1., 1.),
        out: (0., 0.),
        segment: Segment::Linear,
    }
}

#[test]
fn key_tangent_times_and_elastic_parameters_must_be_in_domain() {
    for (incoming, outgoing, amplitude, period) in [
        (-0.1, 0., 1., 1.),
        (1.1, 0., 1., 1.),
        (1., -0.1, 1., 1.),
        (1., 1.1, 1., 1.),
        (1., 0., 0.99, 1.),
        (1., 0., f64::NAN, 1.),
        (1., 0., 1., 0.),
        (1., 0., 1., -1.),
        (1., 0., 1., f64::INFINITY),
    ] {
        let mut s = video();
        let mut k = key(0., 1.);
        k.in_.0 = incoming;
        k.out.0 = outgoing;
        k.segment = Segment::Elastic {
            amplitude,
            period,
            dir: EaseDir::Out,
        };
        clip(layer(&mut s, "timeline")).1.opacity =
            Animated::Keyframed(vec![k], Extrapolation::HOLD);
        assert!(matches!(s.validate(), Err(PlanError::Invalid(_))), "{k:?}");
    }
}

#[test]
fn transform_components_must_fit_drawing_precision() {
    let limit = f64::from(f32::MAX);
    for field in ["x", "y", "path", "anchor", "opacity", "rotation"] {
        for (v, fits) in [(limit, true), (limit * 1.01, false)] {
            let mut s = video();
            let t = clip(layer(&mut s, "timeline")).1;
            let value = Animated::Constant(v);
            match field {
                "x" => {
                    t.position = Position::Axes {
                        x: value,
                        y: Animated::Constant(0.),
                    }
                }
                "y" => {
                    t.position = Position::Axes {
                        x: Animated::Constant(0.),
                        y: value,
                    }
                }
                "path" => {
                    t.position = path(1, 0);
                    let Position::Path { nodes, .. } = &mut t.position else {
                        unreachable!()
                    };
                    nodes[0].point = (v, 0.);
                }
                "anchor" => t.anchor[1] = value,
                "opacity" => t.opacity = value,
                "rotation" => t.rotation_degrees = value,
                _ => unreachable!(),
            }
            assert_drawable(&s, field, fits);
        }
    }
}

fn assert_drawable(s: &SceneDescription, name: &str, fits: bool) {
    let result = Snapshot::new(s);
    if fits {
        assert!(result.is_ok(), "{name} inside");
    } else {
        assert!(
            matches!(result, Err(PlanError::Representation(_))),
            "{name} outside"
        );
    }
}

#[test]
fn drawing_envelope_includes_offsets_and_segment_overshoot() {
    let limit = f64::from(f32::MAX);
    for family in ["offset", "elastic", "spline"] {
        for fits in [true, false] {
            let mut s = video();
            let (keys, after) = if family == "offset" {
                let peak = if fits { 0.59 } else { 0.9 };
                (
                    vec![
                        key(0., 0.),
                        key(125_000., peak * limit),
                        key(250_000., 0.2 * limit),
                    ],
                    Extrapolate::Offset,
                )
            } else {
                let mut a = key(0., 0.);
                if family == "elastic" {
                    a.segment = Segment::Elastic {
                        dir: EaseDir::Out,
                        amplitude: 3.,
                        period: 0.3,
                    };
                } else {
                    a.segment = Segment::Spline;
                    a.out.1 = 3.;
                }
                let end = if fits { 0.99 } else { 1.01 };
                (vec![a, key(500_000., end * limit / 4.)], Extrapolate::Hold)
            };
            let x = Animated::Keyframed(
                keys,
                Extrapolation {
                    before: Extrapolate::Hold,
                    after,
                },
            );
            clip(layer(&mut s, "timeline")).1.position = Position::Axes {
                x,
                y: Animated::Constant(0.),
            };
            assert_drawable(&s, family, fits);
        }
    }
}

#[test]
fn empty_root_has_a_distinct_planning_error() {
    let mut s = video();
    s.compositions.get_mut("timeline").unwrap().tracks.clear();
    let error = s.validate().unwrap_err();
    assert_eq!(error, PlanError::EmptyRoot);
    assert_eq!(error.to_string(), "no visible layers");
}

#[test]
fn render_divisor_rounds_each_target_outwards_without_changing_draws_or_sources() {
    use weftcut_video::{Resource, RGBA8_BYTES, WORKING_BYTES};
    let mut scene = nested();
    scene.compositions.get_mut("timeline").unwrap().size = (321, 239);
    let child = scene.compositions.get_mut("child").unwrap();
    child.size = (1, 13);
    child.tracks[0].layers.push(solid("in", 0..500_000));
    child.transitions.push(crossfade("base", "in", 500_000));
    let full = Snapshot::new(&scene).unwrap();
    let draws = |s: &Snapshot| {
        s.passes(0)
            .into_iter()
            .flat_map(|pass| pass.draws.into_iter().map(|draw| draw.params))
            .collect::<Vec<_>>()
    };
    for (divisor, root, height) in [(1u16, (321, 239), 13), (2, (161, 120), 7), (4, (81, 60), 4)] {
        let s = Snapshot::scaled(&scene, divisor.try_into().unwrap()).unwrap();
        assert_eq!(s.size(), root);
        assert_eq!(draws(&s), draws(&full));
        assert_eq!(s.demand().decoder_sizes, [(320, 240)]);
        assert_eq!(s.clips()[0].source, full.clips()[0].source);
        let targets: Vec<_> = s
            .resources()
            .iter()
            .filter(|r| matches!(r, Resource::Target(_)))
            .map(Resource::size)
            .collect();
        assert_eq!(targets, [(1, height); 3]);
        let scene_bytes = (3 * u64::from(height) + 1) * WORKING_BYTES;
        assert_eq!(s.demand().scene_bytes, scene_bytes);
        assert_eq!(
            s.demand().texture_bytes,
            scene_bytes + u64::from(root.0 * root.1) * (WORKING_BYTES + RGBA8_BYTES)
        );
    }
}

#[test]
fn picture_frame_changes_only_the_pivot_before_signed_scaling_and_rotation() {
    let mut scene = video();
    let layer = layer(&mut scene, "timeline");
    let mut transform = clip(layer).1.clone();
    transform.anchor = [Animated::Constant(0.25), Animated::Constant(0.75)];
    transform.position = Position::Axes {
        x: Animated::Constant(41.),
        y: Animated::Constant(31.),
    };
    transform.scale = [Animated::Constant(3.), Animated::Constant(0.5)];
    transform.rotation_degrees = Animated::Constant(90.);
    transform.flipped[0] = true;
    layer.input = LayerInput::Picture {
        picture: PictureSource {
            sequence: None,
            key: 8,
            extent: (8, 4),
            frame: None,
        },
        transform,
        motion: Default::default(),
        snap_at_rest: false,
    };
    for (frame, expected) in [
        (None, [2., 3.]),
        (
            Some(AnchorFrame {
                origin: [-2., -5.],
                size: [16., 12.],
            }),
            [2., 4.],
        ),
        (
            Some(AnchorFrame {
                origin: [1.25, 0.5],
                size: [4., 2.],
            }),
            [2.25, 2.],
        ),
        (
            Some(AnchorFrame {
                origin: [-8.5, 4.25],
                size: [8., 4.],
            }),
            [-6.5, 7.25],
        ),
    ] {
        let LayerInput::Picture { picture, .. } =
            &mut scene.compositions.get_mut("timeline").unwrap().tracks[0].layers[0].input
        else {
            panic!()
        };
        picture.frame = frame;
        let snapshot = Snapshot::new(&scene).unwrap();
        let params = snapshot.passes(0)[0].draws[0].params;
        assert_eq!([params.anchor[0] * 8., params.anchor[1] * 4.], expected);
        assert_eq!(params.position, [41., 31.]);
        assert_eq!(params.extent, [-24., 2.]);
        assert!(params.rotation[0].abs() < 1e-6);
        assert_eq!(params.rotation[1], 1.);
    }
}

#[test]
fn picture_inputs_fail_in_planning_by_key_and_cause() {
    use weftcut_video::{
        PictureError as E, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE as SIDE, RGBA8_BYTES,
    };
    let rows = (MAX_PICTURE_BYTES / RGBA8_BYTES / u64::from(SIDE)) as u32;
    let mut s = video();
    let l = layer(&mut s, "timeline");
    let transform = clip(l).1.clone();
    let input = |extent, frame| LayerInput::Picture {
        picture: PictureSource {
            sequence: None,
            key: 42,
            extent,
            frame,
        },
        transform: transform.clone(),
        motion: Default::default(),
        snap_at_rest: false,
    };
    l.input = input((SIDE, rows), None);
    let plan = Snapshot::new;
    plan(&s).unwrap();
    for (size, why) in [
        ((0, 1), E::Empty),
        ((1, 0), E::Empty),
        ((SIDE + 1, 1), E::Extent),
        ((1, SIDE + 1), E::Extent),
        ((SIDE, rows + 1), E::Bytes),
    ] {
        layer(&mut s, "timeline").input = input(size, None);
        assert_eq!(
            plan(&s).err(),
            Some(PlanError::Picture(42, why)),
            "{size:?}"
        );
    }
    for (origin, size) in [
        ([0., 0.], [1., 0.]),
        ([0., 0.], [-1., 1.]),
        ([f64::NAN, 0.], [1., 1.]),
        ([0., -f64::MAX], [1., 1.]),
        ([0., 0.], [f64::NAN, 1.]),
        ([0., 0.], [1., f64::INFINITY]),
    ] {
        layer(&mut s, "timeline").input = input((1, 2), Some(AnchorFrame { origin, size }));
        assert_eq!(plan(&s).err(), Some(PlanError::Picture(42, E::Frame)));
    }
    let fade = |span_us, offset| Some(Fade { span_us, offset });
    for (entrance, exit) in [
        (fade(1., -f64::MAX), None),
        (None, fade(0., f64::NAN)),
        (fade(10., f64::INFINITY), None),
        (fade(f64::NAN, 1.), None),
        (None, fade(f64::INFINITY, 1.)),
        (fade(f64::NEG_INFINITY, 1.), None),
    ] {
        let mut bad = input((1, 2), None);
        if let LayerInput::Picture { motion, .. } = &mut bad {
            *motion = EdgeMotion { entrance, exit };
        }
        layer(&mut s, "timeline").input = bad;
        assert!(matches!(plan(&s), Err(PlanError::Representation(_))));
    }
    layer(&mut s, "timeline").input = input((1, 2), None);
    s.compositions.get_mut("timeline").unwrap().tracks[0]
        .layers
        .push(Layer {
            effects: vec![],
            id: "other".into(),
            interval: 0..100_000,
            input: input((2, 1), None),
        });
    assert_eq!(plan(&s).err(), Some(PlanError::Picture(42, E::Conflict)));
}

#[test]
fn picture_fades_have_independent_spans_and_compose_during_overlap() {
    let motion = |a, b| EdgeMotion {
        entrance: Some(Fade {
            span_us: a,
            offset: 8.,
        }),
        exit: Some(Fade {
            span_us: b,
            offset: -16.,
        }),
    };
    let m = motion(8., 4.);
    assert_eq!(m.sample(4., 12.), (0.875, 1.));
    assert_eq!(m.sample(10., 12.), (0.875, -2.));
    assert_eq!(m.sample(4., 6.), (0.875 * 0.875, -1.));
    assert_eq!(m.sample(0., 0.), (1., 0.));
    assert_eq!(m.sample(-1., -3.), (1., 0.));
    for span in [0., -1.] {
        assert_eq!(motion(span, 4.).sample(0., 12.), (1., 0.));
        assert_eq!(motion(8., span).sample(12., 12.), (1., 0.));
        assert_eq!(motion(span, 4.).sample(10., 12.), (0.875, -2.));
    }
}

#[test]
fn picture_lookup_skips_a_child_outside_the_parent_trim() {
    let mut s = nested();
    let child = layer(&mut s, "child");
    let transform = clip(child).1.clone();
    child.interval = 1_000_000..1_500_000;
    child.input = LayerInput::Picture {
        picture: PictureSource {
            sequence: None,
            key: 7,
            extent: (2, 1),
            frame: None,
        },
        transform,
        motion: Default::default(),
        snap_at_rest: false,
    };
    assert!(Snapshot::new(&s).unwrap().pictures().is_empty());
    layer(&mut s, "child").interval.start -= 1;
    let snapshot = Snapshot::new(&s).unwrap();
    assert!(snapshot.pictures()[&7]
        .draws(0)
        .cloned()
        .collect::<Vec<_>>()
        .is_empty());
    layer(&mut s, "child").interval.start = 966_667;
    assert_eq!(
        Snapshot::new(&s).unwrap().pictures()[&7]
            .draws(0)
            .cloned()
            .collect::<Vec<_>>(),
        std::slice::from_ref(&(29..30))
    );
}

#[test]
fn picture_snap_follows_position_including_slides_but_ignores_opacity() {
    let mut scene = video();
    let l = layer(&mut scene, "timeline");
    let mut transform = clip(l).1.clone();
    transform.anchor = [Animated::Constant(0.25), Animated::Constant(0.375)];
    transform.scale[0] = Animated::Constant(1.5);
    transform.position = Position::Axes {
        x: Animated::Keyframed(
            vec![key(100_000., 4.125), key(300_000., 6.125)],
            Extrapolation::HOLD,
        ),
        y: Animated::Constant(-1.875),
    };
    let picture = PictureSource {
        sequence: None,
        key: 1,
        extent: (4, 2),
        frame: None,
    };
    let mut sample = |snap_at_rest, angle, offset, t| {
        transform.rotation_degrees = Animated::Constant(angle);
        layer(&mut scene, "timeline").input = LayerInput::Picture {
            picture,
            transform: transform.clone(),
            snap_at_rest,
            motion: EdgeMotion {
                entrance: Some(Fade {
                    offset,
                    span_us: 200_000.,
                }),
                exit: None,
            },
        };
        let s = Snapshot::new(&scene).unwrap();
        let seek = s.passes(t)[0].draws[0].params;
        let playback = Snapshot::new(&scene).unwrap();
        for i in 0..playback.grid().nearest(t).index {
            playback.passes(playback.grid().frame(i).unwrap().position_us);
        }
        assert_eq!(playback.passes(t)[0].draws[0].params, seek);
        seek
    };
    for t in [100_000, 200_000, 300_000] {
        assert_eq!(sample(true, 0., 0., t), sample(false, 0., 0., t));
    }
    assert_eq!(sample(true, 0., 5., 0), sample(false, 0., 5., 0));
    assert_eq!(sample(true, 15., 0., 0), sample(false, 15., 0., 0));
    assert_eq!(sample(false, 0., 0., 0).position, [4.125, -1.875]);
    for (time, left) in [(0, 3.), (400_000, 5.)] {
        let d = sample(true, 360., 0., time);
        assert_eq!(d.position, [left, -3.]);
        assert_eq!(d.rotation, [1., 0.]);
        assert_eq!(d.anchor, [0.; 2]);
    }
}

#[test]
fn picture_snap_rounds_origin_ties_right_and_up_without_resizing() {
    let mut scene = video();
    let l = layer(&mut scene, "timeline");
    let mut transform = clip(l).1.clone();
    transform.anchor = [Animated::Constant(0.5), Animated::Constant(0.5)];
    for (centre, expected) in [
        (4.75, [3., 2.]),
        (5., [4., 2.]),
        (5.25, [4., 3.]),
        (0.75, [-1., -2.]),
        (1., [0., -2.]),
        (1.25, [0., -1.]),
    ] {
        transform.position = Position::Axes {
            x: Animated::Constant(centre),
            y: Animated::Constant(centre),
        };
        layer(&mut scene, "timeline").input = LayerInput::Picture {
            picture: PictureSource {
                sequence: None,
                key: 1,
                extent: (3, 5),
                frame: None,
            },
            transform: transform.clone(),
            snap_at_rest: true,
            motion: Default::default(),
        };
        let snapshot = Snapshot::new(&scene).unwrap();
        let draw = snapshot.passes(0)[0].draws[0].params;
        assert_eq!(draw.position, expected, "centre {centre}");
        assert_eq!(draw.anchor, [0.; 2]);
        assert_eq!(draw.extent, [3., 5.]);
    }
}

#[test]
fn picture_snap_ignores_motion_outside_the_layer_and_rounds_negative_x_ties_right() {
    let mut scene = nested();
    parent(&mut scene).rate = exact(1, 2);
    let l = layer(&mut scene, "child");
    let mut transform = clip(l).1.clone();
    transform.anchor = [Animated::Constant(0.), Animated::Constant(0.)];
    transform.position = Position::Axes {
        x: Animated::Keyframed(
            vec![
                key(0., -1.5),
                key(1., -1.5),
                key(499_998., -2.5),
                key(500_000., -2.5),
            ],
            Extrapolation {
                before: Extrapolate::Loop,
                after: Extrapolate::Loop,
            },
        ),
        y: Animated::Constant(0.),
    };
    l.input = LayerInput::Picture {
        picture: PictureSource {
            sequence: None,
            key: 1,
            extent: (1, 1),
            frame: None,
        },
        transform,
        snap_at_rest: true,
        motion: Default::default(),
    };
    for (start, t, expected) in [(Exact::ZERO, 0, -1.), (exact(499_999, 2), 500_000, -2.)] {
        parent(&mut scene).source_in = start;
        let s = Snapshot::new(&scene).unwrap();
        assert_eq!(s.passes(t)[0].draws[0].params.position[0], expected);
    }
}

fn cue(id: usize, key: u64, width: u32, interval: std::ops::Range<i64>) -> Layer {
    Layer {
        effects: vec![],
        id: format!("cue-{id}"),
        interval,
        input: LayerInput::Picture {
            picture: PictureSource {
                sequence: None,
                key,
                extent: (width, 1),
                frame: None,
            },
            transform: clip(layer(&mut video(), "timeline")).1.clone(),
            motion: Default::default(),
            snap_at_rest: false,
        },
    }
}

#[test]
fn picture_peak_counts_only_simultaneous_keys_including_both_policy_edges() {
    use weftcut_video::{PictureWindow, STILL_BYTES, WORKING_BYTES};
    let cost = STILL_BYTES + WORKING_BYTES;
    let mut scene = video();
    let root = scene.compositions.get_mut("timeline").unwrap();
    root.frame_rate = (10, 1);
    root.duration_us = 300_000_000;
    for count in [3, 300] {
        scene.compositions.get_mut("timeline").unwrap().tracks[0].layers = (0..count)
            .map(|i| {
                let start = i * 1_000_000;
                cue(i as usize, i as u64, 2, start..start + 1_000_000)
            })
            .collect();
        let mut s = Snapshot::new(&scene).unwrap();
        let canvas = s.demand().texture_bytes - 2 * cost;
        for (lead, behind, keys) in [
            (0, 0, 1),
            (1, 0, 2),
            (0, 1, 2),
            (7, 3, 2),
            (7, 4, 3),
            (0, 0, 1),
        ] {
            let window = PictureWindow { lead, behind };
            s.set_picture_window(window).unwrap();
            assert_eq!(s.demand().scene_bytes, 2 * cost * keys);
            assert_eq!(s.demand().texture_bytes, canvas + 2 * cost * keys);
            let middle = &s.pictures()[&1];
            for frame in 0..30 {
                assert_eq!(
                    middle.resident(frame, window).next().is_some(),
                    (10 - u64::from(lead)..20 + u64::from(behind)).contains(&frame)
                );
            }
        }
    }
}

#[test]
fn picture_union_survives_trims_rates_and_transition_captures() {
    use weftcut_video::{PictureWindow, TextureSource, STILL_BYTES, WORKING_BYTES};
    let mut s = nested();
    s.compositions.get_mut("timeline").unwrap().frame_rate = (10, 1);
    parent(&mut s).source_in = exact(100_001, 2);
    parent(&mut s).rate = exact(1, 2);
    let child = s.compositions.get_mut("child").unwrap();
    child.tracks[0].layers = vec![
        cue(0, 7, 2, 200_001..300_001),
        cue(1, 7, 2, 0..250_001),
        cue(2, 7, 2, 50_001..100_001),
        cue(3, 7, 2, 400_001..450_001),
        cue(6, 7, 2, 450_001..600_000),
        cue(4, 8, 3, 150_000..250_000),
        cue(5, 9, 7, 100_001..150_000),
    ];
    child.transitions.push(Transition {
        from_layer: "cue-1".into(),
        to_layer: "cue-4".into(),
        duration_us: 100_000,
        kind: TransitionKind::Crossfade,
    });
    let mut s = Snapshot::new(&s).unwrap();
    assert_eq!(
        s.pictures()[&7].draws(0).cloned().collect::<Vec<_>>(),
        &[0..6, 8..10]
    );
    assert_eq!(
        s.pictures()[&8].draws(0).cloned().collect::<Vec<_>>(),
        std::slice::from_ref(&(2..4))
    );
    assert!(s.pictures()[&9]
        .draws(0)
        .cloned()
        .collect::<Vec<_>>()
        .is_empty());
    for i in 0..=s.grid().last().index {
        let passes = s.passes(s.grid().frame(i).unwrap().position_us);
        for (&key, plan) in s.pictures() {
            let drawn = passes
                .iter()
                .flat_map(|p| &p.draws)
                .any(|d| matches!(d.source, TextureSource::Picture(k) if k.key == key));
            assert_eq!(plan.resident(i, Default::default()).next().is_some(), drawn);
        }
    }
    let cost = STILL_BYTES + WORKING_BYTES;
    assert_eq!(s.demand().picture_bytes, 5 * cost);
    s.set_picture_window(PictureWindow {
        lead: u32::MAX,
        behind: u32::MAX,
    })
    .unwrap();
    assert_eq!(s.demand().picture_bytes, 5 * cost);
    assert_eq!(
        s.demand().scene_bytes,
        5 * cost + 3 * 320 * 240 * WORKING_BYTES
    );
}

#[test]
fn picture_requote_checks_canvas_overflow_without_changing_the_previous_demand() {
    use weftcut_video::{
        PictureWindow, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE, RGBA8_BYTES, STILL_BYTES, WORKING_BYTES,
    };
    let mut scene = video();
    let root = scene.compositions.get_mut("timeline").unwrap();
    // The two canvases cost 2^64 - 2^32 bytes. Keep that last 2^32
    // available to distinguish the simultaneous peak from the sum.
    root.size = (u32::MAX / 3, 1 << 30);
    root.frame_rate = (10, 1);
    let limit = MAX_PICTURE_SIDE;
    let rows = MAX_PICTURE_BYTES / RGBA8_BYTES / u64::from(limit);
    let cost = u64::from(limit) * rows * (WORKING_BYTES + STILL_BYTES);
    let count = (1u64 << 32).div_ceil(cost);
    root.duration_us = count as i64 * 100_000;
    root.tracks[0].layers = (0..count)
        .map(|i| {
            let start = i as i64 * 100_000;
            let mut l = cue(i as usize, i, limit, start..start + 100_000);
            let LayerInput::Picture { picture, .. } = &mut l.input else {
                unreachable!()
            };
            picture.extent.1 = rows as u32;
            l
        })
        .collect();
    let mut s = Snapshot::new(&scene).unwrap();
    let before = s.demand().texture_bytes;
    assert!(s
        .set_picture_window(PictureWindow {
            lead: count as u32,
            behind: 0
        })
        .is_err());
    assert_eq!(s.demand().texture_bytes, before);
    assert_eq!(s.demand().scene_bytes, cost);
    assert_eq!(s.demand().picture_bytes, cost);
}

fn adjustment(amount: Animated<f64>) -> Effect {
    Effect {
        kind: EffectKind::Contrast,
        params: Box::new([amount]),
    }
}

#[test]
fn effects_validate_tracks_and_their_drawing_envelope() {
    let mut scene = video();
    for amount in [
        Animated::Keyframed(vec![], Default::default()),
        Animated::Constant(f64::NAN),
    ] {
        layer(&mut scene, "timeline").effects = vec![adjustment(amount)];
        assert!(matches!(scene.validate(), Err(PlanError::Invalid(_))));
    }
    layer(&mut scene, "timeline").effects = vec![adjustment(Animated::Constant(f64::MAX))];
    assert!(matches!(
        scene.validate(),
        Err(PlanError::Representation(_))
    ));
}

#[test]
fn effects_sample_the_transform_clock_inside_a_trimmed_fast_group() {
    let mut scene = nested();
    let time = parent(&mut scene);
    time.source_in = exact(100_001, 2);
    time.rate = exact(2, 1);
    time.source_out = exact(3_000_000, 1);
    let child = layer(&mut scene, "child");
    child.interval.start = 100_000;
    let amount = Animated::Keyframed(
        vec![key(0., 0.), key(400_000., 400_000.)],
        Default::default(),
    );
    child.effects.push(adjustment(amount.clone()));
    child.effects.push(Effect {
        kind: EffectKind::Blur,
        params: Box::new([Animated::Keyframed(
            vec![key(0., 0.), key(400_000., 25.)],
            Default::default(),
        )]),
    });
    child.effects.push(Effect {
        kind: EffectKind::ChromaKey,
        params: (1..=10)
            .map(|i| {
                let offset = f64::from(i);
                Animated::Keyframed(
                    vec![key(0., offset), key(400_000., offset + 400_000.)],
                    Default::default(),
                )
            })
            .collect(),
    });
    child.effects.push(Effect {
        kind: EffectKind::Sharpen,
        params: Box::new([amount.clone()]),
    });
    let (source, transform) = clip(child);
    source.rate = exact(1, 2);
    transform.rotation_degrees = amount;
    let p = Snapshot::new(&scene).unwrap();
    for (root, local) in [(100_000, 150_000.5_f32), (200_000, 350_000.5)] {
        let passes = p.passes(root);
        let draw = &passes[0].draws[0];
        assert_eq!(
            draw.effects()
                .map(|(k, p)| (k, p.collect::<Vec<_>>()))
                .collect::<Vec<_>>(),
            [
                (EffectKind::Contrast, vec![local]),
                (EffectKind::Blur, vec![(f64::from(local) / 16_000.) as f32]),
                (
                    EffectKind::ChromaKey,
                    (1..=10).map(|i| local + i as f32).collect()
                ),
                (EffectKind::Sharpen, vec![local])
            ]
        );
        assert_eq!(
            draw.params.rotation[0],
            f64::from(local).to_radians().cos() as f32
        );
        assert_eq!(passes[1].draws[0].effects().len(), 0);
    }
}

#[test]
fn effects_are_on_the_capture_and_the_group_draw_only() {
    let mut scene = nested();
    let grade = adjustment(Animated::Constant(40.));
    layer(&mut scene, "timeline").effects = vec![grade.clone()];
    let root = scene.compositions.get_mut("timeline").unwrap();
    root.tracks[0].layers.push(solid("next", 0..500_000));
    root.transitions.push(crossfade("group", "next", 500_000));
    let p = Snapshot::new(&scene).unwrap();
    let passes = p.passes(100_000);
    assert_eq!(passes.len(), 4);
    let draws: Vec<_> = passes.iter().map(|p| &p.draws[0]).collect();
    assert_eq!(
        draws.iter().map(|d| d.effects().len()).collect::<Vec<_>>(),
        [0, 1, 0, 0]
    );
    assert!(
        matches!(draws[1].source, weftcut_video::TextureSource::Resource(i) if Some(i)==passes[0].target)
    );
    assert!(
        matches!(draws[3].source, weftcut_video::TextureSource::Resource(i) if Some(i)==passes[1].target)
    );
    assert_eq!(draws[3].second, passes[2].target);
}

#[test]
fn effects_quote_the_peak_on_the_root_grid_including_nested_draws() {
    use weftcut_video::EFFECT_BYTES;
    let mut scene = nested();
    let plain = Snapshot::new(&scene).unwrap();
    assert_eq!(plain.demand().effect_bytes, 0);
    let grade = adjustment(Animated::Constant(-60.));
    layer(&mut scene, "child").effects = vec![grade.clone(); 2];
    let root = scene.compositions.get_mut("timeline").unwrap();
    let mut late = solid("late", 500_000..1_000_000);
    late.effects = vec![grade.clone(); 2];
    let mut between = solid("between", 1..2);
    between.effects = vec![grade.clone(); 9];
    root.tracks[0].layers.extend([late, between]);
    let at_cut = Snapshot::new(&scene).unwrap();
    assert_eq!(at_cut.demand().effect_bytes, 2 * EFFECT_BYTES);
    layer(&mut scene, "timeline").effects.push(grade);
    let p = Snapshot::new(&scene).unwrap();
    let peak = 3 * EFFECT_BYTES;
    assert_eq!(p.demand().effect_bytes, peak);
    let extra = weftcut_video::WORKING_BYTES + 2 * peak;
    assert_eq!(p.demand().scene_bytes, plain.demand().scene_bytes + extra);
    assert_eq!(
        p.demand().texture_bytes,
        plain.demand().texture_bytes + extra
    );
    assert_eq!(p.resources().len(), at_cut.resources().len());
    for (t, count) in [(0, 3), (500_000, 3), (1_000_000, 0)] {
        let passes = p.passes(t);
        assert_eq!(
            passes
                .iter()
                .flat_map(|p| &p.draws)
                .map(|d| d.effects().len())
                .sum::<usize>(),
            count
        );
        assert_eq!(passes.len(), plain.passes(t).len());
    }
}

#[test]
fn blur_targets_bound_the_largest_sampled_padded_canvas_and_reuse_both_at_a_cut() {
    use weftcut_video::{EFFECT_BYTES, WORKING_BYTES};
    let blur = |strength| Effect {
        kind: EffectKind::Blur,
        params: Box::new([Animated::Constant(strength)]),
    };
    let mut scene = video();
    let root = scene.compositions.get_mut("timeline").unwrap();
    root.size = (21, 13);
    let mut after = solid("after", 500_000..1_000_000);
    after.effects = vec![blur(-2.875), blur(0.375)];
    let mut between = solid("between", 1..2);
    between.effects = vec![blur(100.)];
    root.tracks[0].layers.extend([after, between]);
    let once = Snapshot::new(&scene).unwrap();
    layer(&mut scene, "timeline").effects = vec![blur(1.)];
    let twice = Snapshot::new(&scene).unwrap();
    assert_eq!(once.demand().texture_bytes, twice.demand().texture_bytes);
    assert_eq!(twice.resources().len(), 3);
    for (d, size) in [(1, (33, 25)), (2, (19, 15)), (4, (10, 8))] {
        let p = Snapshot::scaled(&scene, std::num::NonZeroU16::new(d).unwrap()).unwrap();
        let [a, b] = p.filter_targets().unwrap();
        assert_ne!(a, b);
        for i in [a, b] {
            assert!(matches!(p.resources()[i],weftcut_video::Resource::Target(s) if s == size));
        }
        let bytes =
            (2 * u64::from(size.0) * u64::from(size.1) + 1) * WORKING_BYTES + 4 * EFFECT_BYTES;
        assert_eq!(p.demand().scene_bytes, bytes);
        assert_eq!(
            p.demand().texture_bytes,
            bytes
                + u64::from(p.size().0)
                    * u64::from(p.size().1)
                    * (WORKING_BYTES + weftcut_video::RGBA8_BYTES)
        );
    }
    layer(&mut scene, "timeline").effects = vec![blur(f64::from(u32::MAX))];
    assert!(matches!(
        Snapshot::new(&scene),
        Err(PlanError::Representation(_))
    ));
}

#[test]
fn blur_on_an_unsampled_interval_needs_no_targets() {
    let mut s = video();
    let l = layer(&mut s, "timeline");
    l.interval = 1..2;
    l.effects = vec![Effect {
        kind: EffectKind::Blur,
        params: Box::new([Animated::Constant(8.)]),
    }];
    let p = Snapshot::new(&s).unwrap();
    assert!(p.filter_targets().is_none());
    assert_eq!(p.demand().scene_bytes, 0);
}

#[test]
fn blur_reserves_the_extrapolated_strength_in_a_larger_child() {
    let mut s = nested();
    s.compositions.get_mut("child").unwrap().size = (401, 245);
    let ex = Extrapolation {
        after: Extrapolate::Continue,
        ..Default::default()
    };
    layer(&mut s, "child").effects.push(Effect {
        kind: EffectKind::Blur,
        params: Box::new([Animated::Keyframed(
            vec![key(0., 0.), key(100_000., -2.)],
            ex,
        )]),
    });
    layer(&mut s, "timeline").effects.push(Effect {
        kind: EffectKind::Blur,
        params: Box::new([Animated::Constant(1.)]),
    });
    let p = Snapshot::new(&s).unwrap();
    // The child layer runs for 500 ms. Continuing the slope reaches -10.
    for i in p.filter_targets().unwrap() {
        assert_eq!(p.resources()[i].size(), (441, 285));
    }
}

#[test]
fn every_key_parameter_must_be_present_and_drawable() {
    use EffectKind::ChromaKey;
    let mut s = video();
    for count in [9, 11] {
        layer(&mut s, "timeline").effects = vec![Effect {
            kind: ChromaKey,
            params: vec![Animated::Constant(1.); count].into(),
        }];
        assert!(matches!(s.validate(), Err(PlanError::Invalid(_))));
    }
    for value in [f64::NAN, f64::MAX] {
        let mut params = vec![Animated::Constant(1.); 10];
        params[9] = Animated::Constant(value);
        layer(&mut s, "timeline").effects = vec![Effect {
            kind: ChromaKey,
            params: params.into(),
        }];
        let error = s.validate().err().unwrap();
        assert_eq!(
            matches!(error, PlanError::Representation(_)),
            value.is_finite()
        );
    }
}

#[test]
fn mixed_width_effects_reserve_the_peak_in_words_and_only_blur_pads_the_pair() {
    use EffectKind::*;
    let step = |kind: EffectKind| Effect {
        kind,
        params: kind
            .parameters()
            .iter()
            .map(|_| Animated::Constant(50.))
            .collect(),
    };
    let mut s = nested();
    let child = (401u32, 245u32);
    s.compositions.get_mut("child").unwrap().size = child;
    layer(&mut s, "child").effects = vec![step(ChromaKey)];
    let mut late = solid("late", 500_000..1_000_000);
    late.effects = vec![step(Sharpen); 5];
    let mut between = solid("between", 1..2);
    between.effects = vec![step(ChromaKey); 8];
    s.compositions.get_mut("timeline").unwrap().tracks[0]
        .layers
        .extend([late, between]);
    layer(&mut s, "timeline").effects = vec![step(Sharpen)];
    for d in [1u16, 2, 4] {
        let p = Snapshot::scaled(&s, d.try_into().unwrap()).unwrap();
        assert_eq!(p.demand().effect_bytes, (11 + 2) * size_of::<u32>() as u64);
        let d = u32::from(d);
        for i in p.filter_targets().unwrap() {
            assert_eq!(
                p.resources()[i].size(),
                (child.0.div_ceil(d), child.1.div_ceil(d))
            );
        }
    }
    layer(&mut s, "child")
        .effects
        .extend([step(Blur), step(Sharpen)]);
    let p = Snapshot::new(&s).unwrap();
    for i in p.filter_targets().unwrap() {
        assert_eq!(p.resources()[i].size(), (child.0 + 200, child.1 + 200));
    }
}

fn sequence(key: u64, span: std::ops::Range<i64>, seq: PictureSequence) -> Layer {
    let mut item = cue(key as usize, key, 7, span);
    let LayerInput::Picture { picture, .. } = &mut item.input else {
        unreachable!()
    };
    picture.extent = (7, 5);
    picture.sequence = Some(seq);
    item
}

fn clocked() -> PictureSequence {
    PictureSequence {
        frames: 37,
        grid: (30, 1),
        start_us: Exact::ZERO,
        rate: Exact::ONE,
        divisor: std::num::NonZeroU16::MIN,
    }
}

#[test]
fn sequence_samples_exact_parent_trims_phases_and_rates_on_the_content_grid() {
    use weftcut_video::TextureSource;
    for grid in [(24_000, 1001), (30, 1), (60, 1)] {
        for (start_us, rate) in [
            (exact(-160_001, 2), exact(1, 2)),
            (Exact::ZERO, Exact::ONE),
            (exact(133_331, 4), exact(5, 3)),
            (exact(100_000, 1), exact(4, 1)),
        ] {
            for parent_rate in [
                None,
                Some(exact(1, 3)),
                Some(exact(2, 3)),
                Some(exact(3, 2)),
            ] {
                let mut s = if parent_rate.is_some() {
                    nested()
                } else {
                    video()
                };
                let trim = if let Some(r) = parent_rate {
                    let p = parent(&mut s);
                    p.source_in = exact(300_001, 2);
                    p.source_out = exact(2_000_000, 1);
                    p.rate = r;
                    130_001
                } else {
                    0
                };
                let seq = PictureSequence {
                    grid,
                    start_us,
                    rate,
                    ..clocked()
                };
                *layer(
                    &mut s,
                    if parent_rate.is_some() {
                        "child"
                    } else {
                        "timeline"
                    },
                ) = sequence(7, trim..1_700_000, seq);
                let snap = Snapshot::new(&s).unwrap();
                for i in 0..=snap.grid().last().index {
                    let t = snap.grid().frame(i).unwrap().position_us;
                    let local = match parent_rate {
                        Some(r) => exact(t, 1)
                            .times(r)
                            .unwrap()
                            .plus(exact(300_001, 2))
                            .unwrap()
                            .minus(exact(trim, 1))
                            .unwrap(),
                        None => exact(t, 1),
                    };
                    let visible = t < if parent_rate.is_some() {
                        1_000_000
                    } else {
                        1_700_000
                    };
                    let expected = visible.then(|| {
                        let us = start_us
                            .plus(local.times(rate).unwrap())
                            .unwrap()
                            .floor()
                            .max(0);
                        weftcut_eval::frame_index_floor(us, grid.0, grid.1)
                            .min(i64::from(seq.frames - 1)) as u32
                    });
                    let draws = snap.passes(t);
                    let actual = draws
                        .iter()
                        .flat_map(|p| &p.draws)
                        .find_map(|d| match d.source {
                            TextureSource::Picture(k) => Some(k.frame),
                            _ => None,
                        });
                    assert_eq!(
                        actual, expected,
                        "grid {grid:?}, time {t}, parent {parent_rate:?}"
                    );
                    let held = snap.resident_pictures(i, Default::default());
                    assert_eq!(
                        held.iter().map(|k| k.frame).collect::<Vec<_>>(),
                        expected.into_iter().collect::<Vec<_>>()
                    );
                }
            }
        }
    }
}

#[test]
fn sequence_window_and_quote_are_the_union_of_exact_draws_even_for_shared_frames() {
    use std::collections::BTreeSet;
    use weftcut_video::{PictureWindow, TextureSource, STILL_BYTES, WORKING_BYTES};
    for divisor in [1, 2, 4] {
        let mut s = video();
        let seq = PictureSequence {
            divisor: divisor.try_into().unwrap(),
            rate: exact(2, 1),
            ..clocked()
        };
        let mut copy = sequence(
            1,
            200_000..1_500_000,
            PictureSequence {
                rate: exact(1, 2),
                ..seq
            },
        );
        copy.id = "copy".into();
        s.compositions.get_mut("timeline").unwrap().tracks[0].layers = vec![
            sequence(1, 0..1_000_000, seq),
            copy,
            sequence(
                2,
                800_000..2_000_000,
                PictureSequence {
                    grid: (24_000, 1001),
                    ..seq
                },
            ),
            cue(3, 3, 2, 750_000..1_000_000),
        ];
        let mut snap = Snapshot::scaled(&s, 4.try_into().unwrap()).unwrap();
        let draws: Vec<Vec<_>> = (0..=snap.grid().last().index)
            .map(|i| {
                let t = snap.grid().frame(i).unwrap().position_us;
                snap.passes(t)[0]
                    .draws
                    .iter()
                    .map(|d| {
                        let TextureSource::Picture(id) = d.source else {
                            panic!()
                        };
                        if id.key != 3 {
                            assert_eq!(d.params.extent, [7., 5.]);
                            assert_eq!(id.divisor, divisor);
                        }
                        id
                    })
                    .collect()
            })
            .collect();
        let d = u64::from(divisor);
        let area = 7u64.div_ceil(d) * 5u64.div_ceil(d);
        for (lead, behind) in [(0, 0), (1, 0), (0, 3), (6, 2), (60, 60)] {
            let window = PictureWindow { lead, behind };
            snap.set_picture_window(window).unwrap();
            let mut peak = 0;
            for i in 0..draws.len() {
                let expected: BTreeSet<_> = draws
                    [i.saturating_sub(behind as usize)..(i + lead as usize + 1).min(draws.len())]
                    .iter()
                    .flatten()
                    .copied()
                    .collect();
                assert_eq!(snap.resident_pictures(i as u64, window), expected);
                let upcoming = expected
                    .iter()
                    .filter_map(|&id| {
                        draws[i..]
                            .iter()
                            .take(lead as usize + 1)
                            .position(|frame| frame.contains(&id))
                            .map(|delta| (id, (i + delta) as u64))
                    })
                    .collect();
                assert_eq!(snap.picture_needs(i as u64, lead), upcoming);
                peak = peak.max(
                    expected
                        .iter()
                        .map(|id| if id.key == 3 { 2 } else { area })
                        .sum::<u64>(),
                );
            }
            assert_eq!(
                snap.demand().picture_bytes,
                peak * (STILL_BYTES + WORKING_BYTES)
            );
        }
    }
}

#[test]
fn sequence_clock_and_identity_are_validated_before_admission() {
    let mut s = video();
    for seq in [
        PictureSequence {
            frames: 0,
            ..clocked()
        },
        PictureSequence {
            grid: (0, 1),
            ..clocked()
        },
        PictureSequence {
            grid: (1, 0),
            ..clocked()
        },
        PictureSequence {
            grid: (1_000_001, 1),
            ..clocked()
        },
        PictureSequence {
            rate: Exact::ZERO,
            ..clocked()
        },
        PictureSequence {
            rate: exact(-1, 1),
            ..clocked()
        },
    ] {
        *layer(&mut s, "timeline") = sequence(7, 0..500_000, seq);
        assert!(Snapshot::new(&s)
            .err()
            .unwrap()
            .to_string()
            .contains("cue-7"));
    }
    let seq = PictureSequence {
        divisor: 2.try_into().unwrap(),
        ..clocked()
    };
    let mut second = sequence(7, 0..500_000, seq);
    second.id = "again".into();
    s.compositions.get_mut("timeline").unwrap().tracks[0].layers =
        vec![sequence(7, 0..500_000, clocked()), second];
    assert_eq!(
        Snapshot::new(&s).err(),
        Some(PlanError::Picture(7, weftcut_video::PictureError::Conflict))
    );
}

#[test]
fn sequence_selects_the_exact_boundary_under_a_fractional_parent() {
    let mut s = nested();
    parent(&mut s).rate = exact(11, 15);
    *layer(&mut s, "child") = sequence(9, 20_000..1_000_000, clocked());
    let snap = Snapshot::new(&s).unwrap();
    let t = 300_000;
    let expected = 6;
    let idx = snap.grid().nearest(t).index;
    let held = snap.resident_pictures(idx, Default::default());
    assert_eq!(held.first().unwrap().frame, expected);
    assert!(
        matches!(snap.passes(t)[0].draws[0].source,weftcut_video::TextureSource::Picture(id) if id.frame==expected)
    );
}

#[test]
fn sequence_run_limit_charges_changes_and_skips_arbitrarily_long_holds() {
    let mut s = video();
    let end = weftcut_video::MAX_PICTURE_RUNS as i64 + 1;
    let c = s.compositions.get_mut("timeline").unwrap();
    c.duration_us = end;
    c.frame_rate = (1_000_000, 1);
    let mut seq = PictureSequence {
        frames: u32::MAX,
        grid: (1_000_000, 1),
        ..clocked()
    };
    *layer(&mut s, "timeline") = sequence(7, 0..end, seq);
    assert!(
        matches!(Snapshot::new(&s),Err(PlanError::Representation(reason)) if reason.contains("cue-7"))
    );
    seq.frames = 2;
    *layer(&mut s, "timeline") = sequence(7, 0..end, seq);
    let snapshot = Snapshot::new(&s).unwrap();
    assert_eq!(
        snapshot.pictures()[&7].draws(1).next(),
        Some(&(1..end as u64))
    );
}

#[test]
fn sequence_floors_once_after_adding_the_start_phase() {
    let mut s = nested();
    parent(&mut s).source_in = exact(1, 2);
    parent(&mut s).source_out = exact(2_000_000, 1);
    *layer(&mut s, "child") = sequence(
        9,
        0..1_000_000,
        PictureSequence {
            start_us: exact(66_665, 2),
            ..clocked()
        },
    );
    let snap = Snapshot::new(&s).unwrap();
    assert_eq!(
        snap.resident_pictures(0, Default::default())
            .first()
            .unwrap()
            .frame,
        1
    );
}

#[test]
fn sequence_floor_survives_products_larger_than_a_machine_word() {
    let mut s = nested();
    let factor = 9_007_199_254_740_991;
    parent(&mut s).source_in = exact(1, factor);
    parent(&mut s).source_out = exact(2_000_000, 1);
    let mut seq = PictureSequence {
        rate: exact(factor, 1),
        grid: (1, u32::MAX),
        frames: u32::MAX,
        ..clocked()
    };
    *layer(&mut s, "child") = sequence(9, 0..1_000_000, seq);
    let snap = Snapshot::new(&s).unwrap();
    for i in 0..30 {
        let t = snap.grid().frame(i).unwrap().position_us;
        let expected =
            (i128::from(t) * i128::from(factor) + 1) / (1_000_000 * i128::from(u32::MAX));
        assert_eq!(
            snap.resident_pictures(i, Default::default())
                .first()
                .unwrap()
                .frame,
            expected as u32
        );
    }
    seq.grid = (1_000_000, 1);
    *layer(&mut s, "child") = sequence(9, 0..1_000_000, seq);
    let snap = Snapshot::new(&s).unwrap();
    assert_eq!(
        snap.resident_pictures(1, Default::default())
            .first()
            .unwrap()
            .frame,
        u32::MAX - 1
    );
}
