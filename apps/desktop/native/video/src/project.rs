use super::{
    animation::{color, Track, Transform},
    scene::{Input, Layer, Resource, Scene, Size, Transition},
    schedule,
    timing::Clock,
    Clip, Demand, Snapshot, Source,
};
use serde_json::Value;
use std::{ops::Range, path::PathBuf};
use weftcut_playback::Grid;

type Result<T> = std::result::Result<T, String>;

fn dimension(value: &Value) -> Result<u32> {
    value
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| *v > 0)
        .ok_or_else(|| "expected a positive dimension or rate".into())
}

fn source(path: PathBuf, meta: &Value, version: Option<&str>) -> Result<Source> {
    let width = dimension(&meta["width"])?;
    let height = dimension(&meta["height"])?;
    if meta["pix_fmt"] != "yuv420p"
        || !matches!(
            meta["color_transfer"].as_str(),
            Some("bt709" | "smpte170m" | "iec61966-2-1") | None
        )
    {
        return Err("expected 8-bit SDR video".into());
    }
    // Match the SDR policy in ffprobeColorSpace.ts before decoder admission.
    let matrix = match meta["color_matrix"].as_str() {
        Some("bt2020nc") => "bt2020-ncl",
        Some(m @ ("bt709" | "smpte170m" | "bt470bg")) => m,
        None if width >= 1280 || height > 576 => "bt709",
        None => "smpte170m",
        _ => return Err("unsupported color matrix".into()),
    };
    let primaries = meta["color_primaries"]
        .as_str()
        .filter(|p| matches!(*p, "bt470bg" | "bt2020"))
        .unwrap_or("bt709");
    Ok(Source {
        path,
        version: version.map(String::from),
        width,
        height,
        matrix: matrix.into(),
        primaries: primaries.into(),
        full_range: meta["color_range"] == "pc",
    })
}

fn size(v: &Value) -> Result<Size> {
    Ok((dimension(&v["width"])?, dimension(&v["height"])?))
}

fn blend(v: &Value) -> Result<u8> {
    [
        "Normal",
        "Multiply",
        "Screen",
        "Overlay",
        "Darken",
        "Lighten",
        "Add",
        "Difference",
    ]
    .iter()
    .position(|s| v == *s)
    .map(|i| i as u8)
    .ok_or_else(|| "unsupported blend".into())
}

struct Builder<F> {
    resolve: F,
    clips: Vec<Clip>,
    resources: Vec<Resource>,
    ancestors: Vec<String>,
    placements: Vec<String>,
    count: usize,
}

impl<F: FnMut(&str) -> Result<PathBuf>> Builder<F> {
    fn allocate(&mut self, resource: Resource) -> usize {
        self.resources.push(resource);
        self.resources.len() - 1
    }

    fn compile(
        &mut self,
        project: &Value,
        id: &str,
        clock: Clock,
        visible: Range<i64>,
    ) -> Result<Scene> {
        if self.ancestors.len() >= 64 || self.ancestors.iter().any(|s| s == id) {
            return Err("invalid composition nesting".into());
        }
        self.ancestors.push(id.into());
        let comp = &project["compositions"][id];
        if comp["color_space"] != "Bt709" {
            return Err("expected BT.709".into());
        }
        let canvas = size(comp)?;
        let duration = comp["duration_us"]
            .as_i64()
            .filter(|d| *d > 0)
            .ok_or("duration")?;
        let visible = clock.project(0..duration, &visible)?;
        let mut scene = Scene {
            size: canvas,
            layers: vec![],
            transitions: vec![],
            backdrop: None,
        };
        for track in comp["tracks"].as_array().ok_or("tracks")? {
            if !track["enabled"].as_bool().ok_or("track visibility")? {
                continue;
            }
            for layer in track["layers"].as_array().ok_or("layers")? {
                let p = &layer["params"];
                if !layer["enabled"].as_bool().ok_or("layer visibility")? || p["kind"] == "Audio" {
                    continue;
                }
                self.count += 1;
                if self.count > 65536 {
                    return Err("expanded scene too large".into());
                }
                let id = layer["id"].as_str().ok_or("layer id")?;
                if layer["effects"].as_array().is_some_and(|a| !a.is_empty()) {
                    return Err(format!("unsupported effects on {id}"));
                }
                let start = layer["t_start_us"].as_i64().ok_or("start")?;
                let end = layer["t_end_us"].as_i64().ok_or("end")?;
                if start < 0 || end <= start || end > duration {
                    return Err(format!("invalid interval for {id}"));
                }
                let span = end - start;
                let interval = clock.project(start..end, &visible)?;
                if interval.is_empty() {
                    continue;
                }
                let local = clock.local(start)?.validate(&interval)?;
                let (input, extent) = match p["kind"].as_str() {
                    Some("VideoClip" | "ImageOverlay") => {
                        let key = p["media"].as_str().ok_or("media")?;
                        let media = &project["media_pool"][key];
                        let meta = &media["metadata"]["video"];
                        let path = (self.resolve)(key)?;
                        if p["kind"] == "VideoClip" {
                            let index = self.clips.len();
                            self.clips.push(Clip {
                                id: id.into(),
                                placements: self.placements.clone(),
                                source: source(path, meta, media["version"].as_str())?,
                                interval: interval.clone(),
                                slot: 0,
                                clock: local.content(p, span)?.validate(&interval)?,
                            });
                            (
                                Input::Video(index),
                                size(media.get("preview_extent").unwrap_or(meta))?,
                            )
                        } else {
                            if meta["nb_frames"].as_u64().unwrap_or(1) > 1 {
                                return Err("animated still".into());
                            }
                            let extent = size(meta)?;
                            (
                                Input::Image(self.allocate(Resource::Image(extent, path))),
                                extent,
                            )
                        }
                    }
                    Some("Color") => {
                        let extent = size(p)?;
                        let white = self
                            .resources
                            .iter()
                            .position(|r| matches!(r, Resource::White))
                            .unwrap_or_else(|| self.allocate(Resource::White));
                        (
                            Input::Color(white, extent, Track::parse(&p["color"], color)?),
                            extent,
                        )
                    }
                    Some("CompositionRef") => {
                        self.placements.push(id.into());
                        let child = self.compile(
                            project,
                            p["composition"].as_str().ok_or("group")?,
                            local.content(p, span)?.validate(&interval)?,
                            interval.clone(),
                        )?;
                        self.placements.pop();
                        let extent = child.size;
                        (
                            Input::Group(self.allocate(Resource::Target(extent)), Box::new(child)),
                            extent,
                        )
                    }
                    _ => return Err(format!("unsupported layer {id}")),
                };
                let (transform, blend) = if matches!(input, Input::Color(..)) {
                    (None, 0)
                } else {
                    (Some(Transform::parse(p, extent)?), blend(&p["blend_mode"])?)
                };
                if blend != 0 && scene.backdrop.is_none() {
                    scene.backdrop = Some(self.allocate(Resource::Target(canvas)))
                }
                scene.layers.push(Layer {
                    id: id.into(),
                    interval,
                    clock: local,
                    span,
                    transform,
                    blend,
                    input,
                });
            }
        }
        self.transitions(&mut scene, &comp["transitions"])?;
        self.ancestors.pop();
        Ok(scene)
    }

    fn transitions(&mut self, scene: &mut Scene, list: &Value) -> Result<()> {
        let canvas = scene.size;
        let mut windows = vec![];
        let mut transitions = vec![];
        for tr in list.as_array().ok_or("transitions")? {
            let from = tr["from_layer"].as_str().ok_or("transition source")?;
            let to = tr["to_layer"].as_str().ok_or("transition destination")?;
            let index = |id: &str| scene.layers.iter().position(|l| l.id == id);
            let (Some(a), Some(b)) = (index(from), index(to)) else {
                continue;
            };
            let span = tr["duration_us"]
                .as_i64()
                .filter(|n| *n > 0)
                .ok_or("invalid transition duration")?;
            if a == b {
                return Err("self transition".into());
            }
            let kind = &tr["kind"];
            let mode = match kind["kind"].as_str() {
                Some("Crossfade") => 1.,
                Some("Wipe") => 2.,
                Some("Slide") => 3.,
                _ => return Err("unknown transition".into()),
            };
            let (x, y) = match kind["direction"].as_str() {
                _ if mode == 1. => (0., 0.),
                Some("left") => (-1., 0.),
                Some("right") => (1., 0.),
                Some("up") => (0., -1.),
                Some("down") => (0., 1.),
                _ => return Err("unknown direction".into()),
            };
            let outgoing = &scene.layers[a].interval;
            let incoming = &scene.layers[b];
            let window = incoming.clock.project(0..span, &incoming.interval)?;
            let overlap = window.start.max(outgoing.start)..window.end.min(outgoing.end);
            if !overlap.is_empty() {
                windows.push((overlap, (), 1));
                transitions.push(([a, b], span, [mode, x, y]));
            }
        }
        if let Some(layout) = schedule::layout(&windows) {
            let targets: Vec<_> = layout
                .largest
                .iter()
                .map(|_| {
                    [
                        self.allocate(Resource::Target(canvas)),
                        self.allocate(Resource::Target(canvas)),
                    ]
                })
                .collect();
            for ((pair, span, kind), slot) in transitions.into_iter().zip(layout.slots) {
                scene.transitions.push(Transition {
                    pair,
                    surfaces: targets[slot],
                    span,
                    kind,
                    clock: scene.layers[pair[1]].clock,
                });
            }
        }
        Ok(())
    }
}

impl Snapshot {
    /// Resolve trusted paths during planning. Only an admitted renderer opens media.
    pub fn from_project(
        project: &Value,
        resolve: impl FnMut(&str) -> Result<PathBuf>,
    ) -> Result<Self> {
        if project["schema_version"] != 8 {
            return Err("unsupported schema".into());
        }
        let id = project["root_id"].as_str().ok_or("no root")?;
        let comp = &project["compositions"][id];
        let duration = comp["duration_us"].as_i64().ok_or("duration")?;
        let grid = Grid::new(
            dimension(&comp["fps"]["num"])?,
            dimension(&comp["fps"]["den"])?,
            duration,
        )
        .ok_or("invalid frame grid")?;
        let mut builder = Builder {
            resolve,
            clips: vec![],
            resources: vec![],
            ancestors: vec![],
            placements: vec![],
            count: 0,
        };
        let scene = builder.compile(project, id, Clock::root(), 0..duration)?;
        if scene.layers.is_empty() {
            return Err("no visible layers".into());
        }
        let Builder {
            mut clips,
            resources,
            ..
        } = builder;
        let size = scene.size;
        let area = |(w, h): Size| u64::from(w) * u64::from(h);
        let inputs: Vec<_> = clips
            .iter()
            .map(|c| {
                (
                    c.interval.clone(),
                    &c.source,
                    area((c.source.width, c.source.height)),
                )
            })
            .collect();
        let mut decoder_sizes = vec![];
        let first = if clips.is_empty() {
            None
        } else {
            let layout = schedule::layout(&inputs).ok_or("invalid video intervals")?;
            for (clip, slot) in clips.iter_mut().zip(layout.slots) {
                clip.slot = slot
            }
            for i in layout.largest {
                let s = &clips[i].source;
                decoder_sizes.push((s.width, s.height));
            }
            Some(layout.first)
        };
        let scene_bytes = resources
            .iter()
            .try_fold(0u64, |total, r| {
                total.checked_add(area(r.size()).checked_mul(
                    if matches!(r, Resource::Image(..)) {
                        8
                    } else {
                        4
                    },
                )?)
            })
            .ok_or("scene size overflow")?;
        let texture_bytes = decoder_sizes
            .iter()
            .try_fold(area(size), |total, &s| {
                total.checked_add(area(s).checked_mul(2)?)
            })
            .and_then(|n| n.checked_mul(4))
            .and_then(|n| n.checked_add(scene_bytes))
            .ok_or("texture budget overflow")?;
        Ok(Self {
            grid,
            size,
            clips,
            first,
            scene,
            resources,
            demand: Demand {
                decoder_sizes,
                texture_bytes,
                scene_bytes,
            },
        })
    }
}
