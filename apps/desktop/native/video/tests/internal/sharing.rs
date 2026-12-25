use crate::{description::*, scene::Input, Snapshot};

#[test]
fn placements_share_the_authored_path_and_effects() {
    let zero = Animated::Constant(0.);
    let t = Transform {
        position: Position::Path {
            progress: zero.clone(),
            nodes: vec![
                PathNode {
                    point: (4., 8.),
                    incoming: (0., 0.),
                    outgoing: (1., 2.),
                    cubic: true
                };
                2
            ],
        },
        anchor: [zero.clone(), zero.clone()],
        scale: [Animated::Constant(1.), Animated::Constant(1.)],
        rotation_degrees: zero,
        opacity: Animated::Constant(1.),
        flipped: [false; 2],
        fade_us: [0.; 2],
        crop: [0., 0., 1., 1.],
    };
    let comp = |layers| Composition {
        size: (10, 10),
        frame_rate: (1, 1),
        duration_us: 1,
        tracks: vec![Track { layers }],
        transitions: vec![],
    };
    let place = |id: &str| Layer {
        effects: vec![],
        id: id.into(),
        interval: 0..1,
        input: LayerInput::NestedComposition {
            composition: "child".into(),
            time: ContentTime {
                source_in: Exact::ZERO,
                source_out: Exact::ONE,
                rate: Exact::ONE,
            },
            transform: t.clone(),
        },
    };
    let child = Layer {
        effects: vec![Effect {
            kind: EffectKind::Highlights,
            params: Box::new([Animated::Constant(-50.)]),
        }],
        id: "image".into(),
        interval: 0..1,
        input: LayerInput::StillImage {
            media: "still".into(),
            transform: t.clone(),
        },
    };
    let p = Snapshot::new(&SceneDescription {
        root: "root".into(),
        compositions: [
            ("root".into(), comp(vec![place("a"), place("b")])),
            ("child".into(), comp(vec![child])),
        ]
        .into(),
        media: [(
            "still".into(),
            MediaSource::Still(StillSource {
                path: "tile.png".into(),
                extent: (3, 3),
            }),
        )]
        .into(),
    })
    .unwrap();
    let authored = |i: usize| {
        let Input::Group(_, scene) = &p.scene.layers[i].input else {
            panic!()
        };
        assert!(p.scene.layers[i].effects.is_none());
        &scene.layers[0]
    };
    let path = |i| authored(i).transform.as_deref().unwrap();
    let chain = |i| authored(i).effects.as_deref().unwrap();
    assert!(
        std::ptr::eq(chain(0), chain(1)),
        "distinct copies of the compiled effects"
    );
    assert!(
        std::ptr::eq(path(0), path(1)),
        "distinct copies of the compiled path"
    );
}
