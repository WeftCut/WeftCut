use std::collections::BTreeMap;
use weftcut_video::description::{
    Animated, Composition, Extrapolation, Kf, Layer, LayerInput, Rgba8, SceneDescription, Segment,
    Track, Transition,
};
use weftcut_video::Snapshot;

fn scene(color: Animated<Rgba8>) -> SceneDescription {
    SceneDescription {
        root: "root".into(),
        compositions: BTreeMap::from([(
            "root".into(),
            Composition {
                size: (320, 240),
                frame_rate: (30, 1),
                duration_us: 1_000_000,
                tracks: vec![Track {
                    layers: vec![Layer {
                        effects: vec![],
                        id: "background".into(),
                        interval: 0..1_000_000,
                        input: LayerInput::SolidColor {
                            size: (320, 240),
                            color,
                        },
                    }],
                }],
                transitions: Vec::<Transition>::new(),
            },
        )]),
        media: BTreeMap::new(),
    }
}

fn pixel(r: u8) -> Rgba8 {
    Rgba8 {
        r,
        g: 34,
        b: 56,
        a: 255,
    }
}

#[test]
fn a_typed_scene_plans_without_project_json_or_the_adapter() {
    let description = scene(Animated::Constant(pixel(12)));
    let snapshot = Snapshot::new(&description).unwrap();
    assert_eq!(snapshot.size(), (320, 240));
    assert!(snapshot.demand().decoder_sizes.is_empty());
    assert_eq!(snapshot.passes(0).len(), 1);
    assert_eq!(snapshot.demand().scene_bytes, weftcut_video::WORKING_BYTES);
}

#[test]
fn an_empty_keyframe_list_is_rejected() {
    let description = scene(Animated::Keyframed(Vec::new(), Extrapolation::default()));
    assert!(Snapshot::new(&description).is_err());
}

#[test]
fn unordered_key_times_are_rejected() {
    let key = |t_us| Kf {
        t_us,
        value: pixel(12),
        in_: (0.0, 0.0),
        out: (1.0, 1.0),
        segment: Segment::Linear,
    };
    let description = scene(Animated::Keyframed(
        vec![key(20.0), key(10.0)],
        Extrapolation::default(),
    ));
    assert!(Snapshot::new(&description).is_err());
}

#[test]
fn a_root_with_no_layers_is_rejected() {
    let mut description = scene(Animated::Constant(pixel(12)));
    description
        .compositions
        .get_mut("root")
        .unwrap()
        .tracks
        .clear();
    assert!(Snapshot::new(&description).is_err());
}

#[test]
fn odd_composition_and_layer_sizes_are_admitted() {
    let mut description = scene(Animated::Constant(pixel(12)));
    let composition = description.compositions.get_mut("root").unwrap();
    composition.size = (321, 241);
    if let LayerInput::SolidColor { size, .. } = &mut composition.tracks[0].layers[0].input {
        *size = (321, 241);
    }
    assert_eq!(Snapshot::new(&description).unwrap().size(), (321, 241));
}
