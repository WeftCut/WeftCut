//! Shared preview/export renderer. Every scope stretches once. Child role stems
//! are mixed before a Group's pitch policy is applied; role gain stays outside.
use super::fx::{check_cancelled, Cancellation};
use super::{
    conform_reader::ConformReader,
    envelope::{apply_crossfades, crossfades_for_layer, sample_gain, sample_pan, Envelope},
    mix::{mix_block, us_to_frame, MixLayer, MixPlan, MIX_BLOCK_FRAMES},
};
use crate::state::audio_role::AudioRole;
use crate::state::timing::TimingFields;
use crate::state::{LayerParams, Project};
use anyhow::{Context, Result};
use std::{
    collections::HashMap,
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    sync::OnceLock,
};
use uuid::Uuid;

#[derive(Clone, serde::Serialize)]
pub struct Stem {
    pub role: AudioRole,
    pub path: PathBuf,
    pub duration_us: i64,
}

pub fn needed(project: &Project) -> bool {
    let any_solo = super::mix::any_role_solo(project.audio_roles.values());
    let is_retimed = |t: &TimingFields| t.rate() != 1.0 || t.source_phase.is_some();
    project.compositions.values().any(|c| {
        c.tracks.iter().filter(|t| t.enabled).any(|t| {
            t.layers
                .iter()
                .filter(|l| l.enabled)
                .any(|l| match &l.params {
                    LayerParams::Audio(p) => {
                        !p.mute
                            && super::mix::role_audible(&project.role_mix(p.role), any_solo)
                            && is_retimed(&p.timing)
                    }
                    LayerParams::CompositionRef(p) => is_retimed(&p.timing),
                    _ => false,
                })
        })
    })
}

fn digest<T: serde::Serialize>(value: &T) -> Result<String> {
    Ok(blake3::hash(&serde_json::to_vec(value)?)
        .to_hex()
        .to_string())
}

/// Keep each atempo stage within [0.5, 2], including extreme legal rates.
fn rate_filter(mut rate: f64, pitch: bool) -> Result<String> {
    anyhow::ensure!(rate.is_finite() && rate > 0.0, "invalid audio rate");
    if rate == 1.0 {
        return Ok("anull".into());
    }
    if !pitch {
        // asetrate accepts integer Hz; compensate its rounding with atempo so
        // duration still follows the authored exact rate.
        let hz = (48_000.0 * rate).round().clamp(1.0, i32::MAX as f64);
        let remainder = rate / (hz / 48_000.0);
        return Ok(format!(
            "asetrate={hz},aresample=48000,{}",
            rate_filter(remainder, true)?
        ));
    }
    let mut filters = Vec::new();
    while rate > 2.0 {
        filters.push("atempo=2".to_owned());
        rate /= 2.0;
    }
    while rate < 0.5 {
        filters.push("atempo=0.5".to_owned());
        rate *= 2.0;
    }
    filters.push(format!("atempo={rate:.17}"));
    Ok(filters.join(","))
}

async fn stretch(
    source: &Path,
    timing: &TimingFields,
    src_in: i64,
    src_out: i64,
    duration: i64,
    dir: &Path,
    cancel: &Cancellation,
) -> Result<PathBuf> {
    check_cancelled(cancel)?;
    stretch_window(
        source,
        timing,
        timing.content_time(src_in, 0.0),
        timing.source_end(src_out),
        duration,
        dir,
        cancel,
    )
    .await
}

async fn stretch_window(
    source: &Path,
    timing: &TimingFields,
    start_us: f64,
    end_us: f64,
    duration: i64,
    dir: &Path,
    cancel: &Cancellation,
) -> Result<PathBuf> {
    check_cancelled(cancel)?;
    let frames = us_to_frame(duration).max(0) as u64;
    // An Audio window may start before its media (ADR 0038): that part is
    // silence, so the read starts at 0 and the stretched sound is delayed by
    // the silence's length in output samples.
    let lead = (-start_us).max(0.0);
    let lead_samples = (lead / timing.rate() * 48_000.0 / 1e6).round() as u64;
    let start = start_us.max(0.0) / 1e6;
    let end = end_us / 1e6;
    let delay = if lead_samples > 0 {
        format!(",adelay=delays={lead_samples}S:all=1")
    } else {
        String::new()
    };
    let graph = format!("[0:a]atrim=start={start:.17}:end={end:.17},asetpts=PTS-STARTPTS,{}{delay},apad=whole_len={frames},atrim=end_sample={frames}[out]", rate_filter(timing.rate(), timing.preserve_pitch != Some(false))?);
    let dest = dir.join(format!("retime-{}.vconf", digest(&(2, source, &graph))?));
    if crate::cache::cached_ok(&dest) {
        crate::cache::touch_if_stale(&dest);
    } else {
        let header = crate::jobs::conform::read_header(source)?;
        if start * 48_000.0 >= header.frame_count as f64 || end_us <= 0.0 {
            // Legal Group overhangs, and an Audio window wholly in its silence,
            // can cover no source samples at all.
            let empty = MixPlan {
                window_start_frame: 0,
                window_end_frame: frames as i64,
                layers: Vec::new(),
            };
            let target = dest.clone();
            let cancel = cancel.clone();
            tokio::task::spawn_blocking(move || write_mix(empty, &target, &cancel)).await??;
        } else {
            super::fx::render_cancellable(source, &graph, &dest, Some(frames), cancel).await?;
        }
        crate::cache::notify_resource_cache_write();
    }
    Ok(dest)
}

fn write_mix(plan: MixPlan, dest: &Path, cancel: &Cancellation) -> Result<()> {
    use crate::jobs::conform::{CONFORM_FORMAT_VERSION, CONFORM_SAMPLE_RATE, MAGIC};
    let tmp = crate::cache::claim_temp(dest)?;
    let result = (|| -> Result<()> {
        let mut f = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        f.write_all(MAGIC)?;
        f.write_all(&CONFORM_FORMAT_VERSION.to_le_bytes())?;
        f.write_all(&CONFORM_SAMPLE_RATE.to_le_bytes())?;
        f.write_all(&2u32.to_le_bytes())?;
        f.write_all(&(plan.window_end_frame as u64).to_le_bytes())?;
        let mut readers = plan
            .layers
            .iter()
            .map(|l| ConformReader::open(&l.conform_path))
            .collect::<Result<Vec<_>>>()?;
        let mut at = 0;
        while at < plan.window_end_frame {
            check_cancelled(cancel)?;
            let n = MIX_BLOCK_FRAMES.min((plan.window_end_frame - at) as usize);
            let mut samples = vec![0.0; n * 2];
            mix_block(&plan, &mut readers, at, n, &mut samples)?;
            for s in samples {
                f.write_all(&s.to_le_bytes())?;
            }
            at += n as i64;
        }
        f.flush()?;
        drop(f);
        crate::cache::promote_temp(dest)?;
        Ok(())
    })();
    if result.is_err() {
        crate::cache::discard_temp(dest);
    }
    result
}

fn composition<'a>(
    project: &'a Project,
    id: Uuid,
    overrides: &'a HashMap<Uuid, PathBuf>,
    dir: &'a Path,
    signature: &'a str,
    depth: usize,
    cancel: &'a Cancellation,
) -> Pin<Box<dyn Future<Output = Result<Vec<Stem>>> + Send + 'a>> {
    Box::pin(async move {
        check_cancelled(cancel)?;
        super::mix::check_nesting(depth)?;
        let comp = project
            .composition(&id)
            .context("audio composition missing")?;
        let mut roles: HashMap<AudioRole, Vec<MixLayer>> = HashMap::new();
        for track in comp.tracks.iter().filter(|t| t.enabled) {
            for layer in track.layers.iter().filter(|l| l.enabled) {
                let duration = layer.t_end_us - layer.t_start_us;
                match &layer.params {
                    LayerParams::Audio(p)
                        if !p.mute
                            && super::mix::role_audible(
                                &project.role_mix(p.role),
                                super::mix::any_role_solo(project.audio_roles.values()),
                            ) =>
                    {
                        let media = project
                            .media_pool
                            .get(&p.media)
                            .context("audio media missing")?;
                        let source = overrides
                            .get(&layer.id)
                            .or(media.conform_path.as_ref())
                            .context("audio conform or effect bake not ready")?;
                        let path = stretch(
                            source,
                            &p.timing,
                            p.src_in_us,
                            p.src_out_us,
                            duration,
                            dir,
                            cancel,
                        )
                        .await?;
                        let mut gain = sample_gain(
                            &p.gain_db,
                            p.fade_in_us as i64,
                            p.fade_out_us as i64,
                            duration,
                        );
                        apply_crossfades(&mut gain, &crossfades_for_layer(comp, layer));
                        roles.entry(p.role).or_default().push(MixLayer {
                            label: layer.id.to_string(),
                            conform_path: path,
                            start_frame: us_to_frame(layer.t_start_us),
                            src_in_frame: 0,
                            src_out_frame: us_to_frame(duration),
                            head_frame: 0,
                            gain,
                            pan: sample_pan(&p.pan, duration),
                        });
                    }
                    LayerParams::CompositionRef(p) => {
                        for child in composition(
                            project,
                            p.composition,
                            overrides,
                            dir,
                            signature,
                            depth + 1,
                            cancel,
                        )
                        .await?
                        {
                            let path = stretch_window(
                                &child.path,
                                &p.timing,
                                p.timing.content_time(p.src_in_us, 0.0),
                                p.timing.content_time(p.src_in_us, duration as f64),
                                duration,
                                dir,
                                cancel,
                            )
                            .await?;
                            roles.entry(child.role).or_default().push(MixLayer {
                                label: layer.id.to_string(),
                                conform_path: path,
                                start_frame: us_to_frame(layer.t_start_us),
                                src_in_frame: 0,
                                src_out_frame: us_to_frame(duration),
                                head_frame: 0,
                                gain: Envelope::constant(1.0, duration),
                                pan: Envelope::constant(0.0, duration),
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        let mut stems = Vec::new();
        for role in AudioRole::ALL {
            let Some(layers) = roles.remove(&role) else {
                continue;
            };
            let path = dir.join(format!("retime-{signature}-{id}-{}.vconf", role.as_str()));
            if crate::cache::cached_ok(&path) {
                crate::cache::touch_if_stale(&path);
            } else {
                let plan = MixPlan {
                    window_start_frame: 0,
                    window_end_frame: us_to_frame(comp.duration_us),
                    layers,
                };
                let dest = path.clone();
                let cancel = cancel.clone();
                tokio::task::spawn_blocking(move || write_mix(plan, &dest, &cancel)).await??;
                crate::cache::notify_resource_cache_write();
            }
            stems.push(Stem {
                role,
                path,
                duration_us: comp.duration_us,
            });
        }
        Ok(stems)
    })
}

pub async fn prepare(
    project: &Project,
    id: Uuid,
    overrides: &HashMap<Uuid, PathBuf>,
) -> Result<Vec<Stem>> {
    prepare_cancellable(project, id, overrides, None).await
}
pub async fn prepare_cancellable(
    project: &Project,
    id: Uuid,
    overrides: &HashMap<Uuid, PathBuf>,
    cancel: Cancellation,
) -> Result<Vec<Stem>> {
    // Concurrent preview/export requests share immutable files. Serialize cache
    // publication; a cancelled request releases this lock and ffmpeg on drop.
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _guard = tokio::select! {
        _ = super::fx::cancelled(&cancel) => anyhow::bail!("export cancelled"),
        guard = LOCK.get_or_init(Default::default).lock() => guard,
    };
    let Some(dir) = project
        .media_pool
        .values()
        .find_map(|m| m.conform_path.as_ref().and_then(|p| p.parent()))
    else {
        return Ok(Vec::new());
    };
    let signature_project = project.clone();
    let sorted: std::collections::BTreeMap<_, _> = overrides.iter().collect();
    let signature = digest(&(2, &signature_project, sorted))?;
    composition(project, id, overrides, dir, &signature, 0, &cancel).await
}

pub fn stem_plan(project: &Project, stems: Vec<Stem>, window: Option<(i64, i64)>) -> MixPlan {
    let (start, end) = window.unwrap_or((0, project.root().duration_us));
    let solo = super::mix::any_role_solo(project.audio_roles.values());
    let layers = stems
        .into_iter()
        .filter_map(|s| {
            let role = project.role_mix(s.role);
            if !super::mix::role_audible(&role, solo) {
                return None;
            }
            Some(MixLayer {
                label: s.role.as_str().into(),
                conform_path: s.path,
                start_frame: 0,
                src_in_frame: 0,
                src_out_frame: us_to_frame(s.duration_us),
                head_frame: 0,
                gain: Envelope::constant(super::mix::role_gain_linear(&role), s.duration_us),
                pan: Envelope::constant(0.0, s.duration_us),
            })
        })
        .collect();
    MixPlan {
        window_start_frame: us_to_frame(start),
        window_end_frame: us_to_frame(end),
        layers,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::conform_reader::write_vconf;
    use crate::state::timing::{Fraction, TimeMap};
    #[test]
    fn cancelling_a_mix_joins_its_work_and_removes_the_partial_cache() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("cancelled.vconf");
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let cancel: Cancellation = Some(Arc::new(move || count.fetch_add(1, Ordering::SeqCst) > 0));
        let result = write_mix(
            MixPlan {
                window_start_frame: 0,
                window_end_frame: 48_000_000,
                layers: vec![],
            },
            &dest,
            &cancel,
        );
        assert!(result.unwrap_err().to_string().contains("cancelled"));
        assert!(calls.load(Ordering::SeqCst) >= 2);
        assert!(!dest.exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    fn timing(num: i64, den: i64, pitch: bool) -> TimingFields {
        TimingFields {
            time_map: Some(TimeMap::Affine {
                rate: Fraction { num, den },
            }),
            preserve_pitch: Some(pitch),
            ..Default::default()
        }
    }
    #[tokio::test]
    async fn a_group_window_past_content_is_exact_duration_silence() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("short.vconf");
        write_vconf(&source, 1, &[0.5; 480]);
        let path = stretch_window(
            &source,
            &timing(2, 1, true),
            1_000_000.0,
            3_000_000.0,
            1_000_000,
            dir.path(),
            &None,
        )
        .await
        .unwrap();
        let mut pcm = ConformReader::open(&path).unwrap();
        assert_eq!(pcm.header.frame_count, 48_000);
        assert!(pcm
            .read_frames(0, 48_000)
            .unwrap()
            .iter()
            .all(|v| *v == 0.0));
    }

    #[tokio::test]
    async fn an_audio_window_before_its_media_plays_silence_then_the_media_from_its_first_sample() {
        assert!(
            crate::ffmpeg::ffmpeg_is_installed(),
            "this integration test requires ffmpeg"
        );
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("dc.vconf");
        write_vconf(&source, 1, &[0.5; 48_000]);
        // 100 ms of silence (4 800 samples) before the media, then 400 ms of it.
        let path = stretch(
            &source,
            &TimingFields::default(),
            -100_000,
            400_000,
            500_000,
            dir.path(),
            &None,
        )
        .await
        .unwrap();
        let mut reader = ConformReader::open(&path).unwrap();
        assert_eq!(reader.header.frame_count, 24_000);
        let pcm = reader.read_frames(0, 24_000).unwrap();
        let first_sound = pcm.iter().position(|v| *v != 0.0).unwrap();
        assert_eq!(first_sound, 4_800);
        assert!(pcm[4_800..].iter().all(|v| (*v - 0.5).abs() < 1e-6));
    }

    fn frequency(samples: &[f32], channels: usize) -> f64 {
        let start = samples.len() / channels / 5;
        let end = samples.len() / channels * 4 / 5;
        let crossings = (start + 1..end)
            .filter(|&i| samples[(i - 1) * channels] <= 0.0 && samples[i * channels] > 0.0)
            .count();
        crossings as f64 * 48000.0 / (end - start) as f64
    }
    #[tokio::test]
    async fn a_layer_stretch_applies_its_duration_and_pitch_policy() {
        assert!(
            crate::ffmpeg::ffmpeg_is_installed(),
            "this integration test requires ffmpeg"
        );
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("tone.vconf");
        let samples: Vec<f32> = (0..96_000)
            .map(|i| (i as f64 * 440.0 * std::f64::consts::TAU / 48000.0).sin() as f32 * 0.2)
            .collect();
        write_vconf(&source, 1, &samples);
        for pitch in [true, false] {
            let path = stretch(
                &source,
                &timing(2, 1, pitch),
                0,
                2_000_000,
                1_000_000,
                dir.path(),
                &None,
            )
            .await
            .unwrap();
            let mut reader = ConformReader::open(&path).unwrap();
            assert_eq!(reader.header.frame_count, 48_000);
            let pcm = reader.read_frames(0, 48_000).unwrap();
            assert!((frequency(&pcm, 1) - if pitch { 440.0 } else { 880.0 }).abs() < 5.0);
        }
    }

    /// Writes 2 s of a 440 Hz mono tone to `path`.
    fn write_tone(path: &Path) {
        let samples: Vec<f32> = (0..96_000)
            .map(|i| (i as f64 * 440.0 * std::f64::consts::TAU / 48000.0).sin() as f32 * 0.2)
            .collect();
        write_vconf(path, 1, &samples);
    }

    /// Root, then a Group at rate 1/2 (pitch kept) holding one rate-2 Audio
    /// layer that plays the tone at `source` with `pitch` as its pitch policy.
    /// Returns the project and its root id.
    fn tone_group_project(source: &Path, pitch: bool) -> (Project, Uuid) {
        use crate::state::animated::Animated;
        use crate::state::composition::Composition;
        use crate::state::decode_route::DecodeRoute;
        use crate::state::layer::{AudioParams, CompositionRefParams, Layer};
        use crate::state::media::{AudioStreamMeta, MediaItem, MediaKind, MediaMetadata};
        use crate::state::project::{ProjectMetadata, ProjectSettings};
        use crate::state::track::Track;
        use crate::state::transform::{BlendMode, Transform};

        fn layer(t_end_us: i64, params: LayerParams) -> Layer {
            Layer {
                id: Uuid::new_v4(),
                label: None,
                t_start_us: 0,
                t_end_us,
                enabled: true,
                locked: false,
                metadata: imbl::HashMap::new(),
                params,
                effects: vec![],
            }
        }
        fn composition(id: Uuid, layer: Layer, duration_us: i64) -> Composition {
            let track = Track {
                id: Uuid::new_v4(),
                label: None,
                enabled: true,
                locked: false,
                muted: false,
                solo: false,
                removable: true,
                role: None,
                transient: false,
                height_px: 64,
                layers: std::iter::once(layer).collect(),
            };
            let mut c = Composition::from_skeleton(id, None, std::iter::once(track).collect());
            c.duration_us = duration_us;
            c
        }

        let media = Uuid::new_v4();
        let (root_id, group_id) = (Uuid::new_v4(), Uuid::new_v4());
        // The child plays 2 s of tone in 1 s; the Group stretches that
        // second back over 2 s of the root.
        let child = layer(
            1_000_000,
            LayerParams::Audio(AudioParams {
                timing: timing(2, 1, pitch),
                media,
                src_in_us: 0,
                src_out_us: 2_000_000,
                gain_db: Animated::Static(0.0),
                pan: Animated::Static(0.0),
                fade_in_us: 0,
                fade_out_us: 0,
                mute: false,
                role: AudioRole::Dialogue,
            }),
        );
        let group = layer(
            2_000_000,
            LayerParams::CompositionRef(CompositionRefParams {
                timing: timing(1, 2, true),
                composition: group_id,
                src_in_us: 0,
                src_out_us: 1_000_000,
                transform: Transform::default(),
                opacity: Animated::Static(1.0),
                blend_mode: BlendMode::Normal,
            }),
        );
        let now = chrono::Utc::now();
        let project = Project {
            schema_version: 1,
            project_id: Uuid::new_v4(),
            metadata: ProjectMetadata {
                name: "retime test".into(),
                created_at: now,
                modified_at: now,
                description: None,
            },
            compositions: [
                composition(root_id, group, 2_000_000),
                composition(group_id, child, 1_000_000),
            ]
            .into_iter()
            .map(|c| (c.id, c))
            .collect(),
            root_id,
            next_group_ordinal: 1,
            media_pool: std::iter::once((
                media,
                MediaItem {
                    id: media,
                    label: None,
                    path_abs: source.to_path_buf(),
                    path_rel: None,
                    kind: MediaKind::Audio,
                    metadata: MediaMetadata {
                        duration_us: Some(2_000_000),
                        video: None,
                        audio: Some(AudioStreamMeta {
                            sample_rate: 48_000,
                            channels: 1,
                            codec: "pcm_f32le".into(),
                            start_pts_us: None,
                        }),
                        ..Default::default()
                    },
                    decode_route: DecodeRoute::Bypass,
                    waveform_path: None,
                    conform_path: Some(source.to_path_buf()),
                    thumbnails_dir: None,
                    file_hash_blake3: "0000000000000000".into(),
                    file_size: 1,
                    file_mtime: 0,
                    imported_at: now,
                },
            ))
            .collect(),
            audio_roles: imbl::HashMap::new(),
            settings: ProjectSettings::default(),
        };
        (project, root_id)
    }

    /// Through the Group walk: a Group at rate 1/2 (pitch kept) restores the
    /// duration of a rate-2 Audio layer inside it while keeping that layer's
    /// pitch policy. Flattening the two rates to 1 would bring back 440 Hz
    /// for the pitch-shifted child.
    #[tokio::test]
    async fn a_group_rate_applies_to_its_stems_and_keeps_the_childs_pitch() {
        assert!(
            crate::ffmpeg::ffmpeg_is_installed(),
            "this integration test requires ffmpeg"
        );
        for pitch in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("tone.vconf");
            write_tone(&source);
            let (project, root_id) = tone_group_project(&source, pitch);

            let stems = prepare(&project, root_id, &HashMap::new()).await.unwrap();
            assert_eq!(stems.len(), 1, "one role, one stem");
            let mut reader = ConformReader::open(&stems[0].path).unwrap();
            assert_eq!(reader.header.frame_count, 96_000, "the Group restores 2 s");
            let pcm = reader.read_frames(0, 96_000).unwrap();
            let hz = frequency(&pcm, reader.header.channels as usize);
            let want = if pitch { 440.0 } else { 880.0 };
            assert!(
                (hz - want).abs() < 5.0,
                "pitch {pitch}: got {hz} Hz, want {want}"
            );
        }
    }

    /// A lock guards edits and never sound (docs/data-model.md#track): with
    /// the Group layer, its Audio child and both their tracks locked, the
    /// renderer prepares the stems of the same project unlocked. Stem paths
    /// carry a digest of the whole project, so the stems compare by content.
    #[tokio::test]
    async fn a_lock_changes_no_retimed_stem() {
        assert!(
            crate::ffmpeg::ffmpeg_is_installed(),
            "this integration test requires ffmpeg"
        );
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("tone.vconf");
        write_tone(&source);
        let (project, root_id) = tone_group_project(&source, true);
        let mut locked = project.clone();
        let ids: Vec<Uuid> = locked.compositions.keys().copied().collect();
        for id in ids {
            let c = locked.compositions.get_mut(&id).unwrap();
            for track in c.tracks.iter_mut() {
                track.locked = true;
                for layer in track.layers.iter_mut() {
                    layer.locked = true;
                }
            }
        }

        let heard = |stems: Vec<Stem>| -> Vec<(AudioRole, i64, String)> {
            stems
                .into_iter()
                .map(|s| {
                    let pcm = std::fs::read(&s.path).unwrap();
                    (
                        s.role,
                        s.duration_us,
                        blake3::hash(&pcm).to_hex().to_string(),
                    )
                })
                .collect()
        };
        let unlocked = heard(prepare(&project, root_id, &HashMap::new()).await.unwrap());
        assert_eq!(unlocked.len(), 1, "the fixture's clip is heard");
        let locked = heard(prepare(&locked, root_id, &HashMap::new()).await.unwrap());
        assert_eq!(locked, unlocked, "locking must not change a retimed stem");
    }

    /// Root, then `levels` nested Groups, the deepest empty: the walk reaches
    /// it without rendering anything. Returns the project and its root id.
    fn silent_chain(levels: usize, source: &Path) -> (Project, Uuid) {
        let (mut project, root_id) = tone_group_project(source, true);
        let template = project.compositions.get(&root_id).unwrap().clone();
        let ids: Vec<Uuid> = (0..=levels).map(|_| Uuid::new_v4()).collect();
        project.compositions = ids
            .iter()
            .enumerate()
            .map(|(depth, &id)| {
                let mut c = template.clone();
                c.id = id;
                match ids.get(depth + 1) {
                    Some(&next) => {
                        if let LayerParams::CompositionRef(r) = &mut c.tracks[0].layers[0].params {
                            r.composition = next;
                        }
                    }
                    None => c.tracks[0].layers.clear(),
                }
                (id, c)
            })
            .collect();
        project.root_id = ids[0];
        (project, ids[0])
    }

    /// The renderer's walk shares the mix plan's depth limit and its error:
    /// a Group exactly at `MAX_COMPOSITION_DEPTH` is walked, one level deeper
    /// is refused rather than rendered.
    #[tokio::test]
    async fn the_renderer_refuses_nesting_past_the_depth_limit() {
        use crate::audio::mix::{PlanError, MAX_COMPOSITION_DEPTH};
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("tone.vconf");

        let (at_limit, root) = silent_chain(MAX_COMPOSITION_DEPTH, &source);
        prepare(&at_limit, root, &HashMap::new())
            .await
            .expect("a Group at the limit is walked");

        let (past, root) = silent_chain(MAX_COMPOSITION_DEPTH + 1, &source);
        let Err(refused) = prepare(&past, root, &HashMap::new()).await else {
            panic!("one level past the limit was walked");
        };
        assert!(
            matches!(
                refused.downcast_ref::<PlanError>(),
                Some(PlanError::NestingTooDeep)
            ),
            "{refused:#}"
        );
    }

    #[test]
    fn needed_ignores_muted_and_disabled_retimed_audio() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("tone.vconf");
        write_tone(&source);
        let (mut project, root_id) = tone_group_project(&source, true);
        let group_id = project
            .compositions
            .keys()
            .copied()
            .find(|&id| id != root_id)
            .unwrap();
        // Replace Group rate with 1.0 so only the leaf Audio layer is retimed.
        let root_layer = &mut project.compositions.get_mut(&root_id).unwrap().tracks[0].layers[0];
        if let LayerParams::CompositionRef(r) = &mut root_layer.params {
            r.timing.time_map = None;
        }
        assert!(
            needed(&project),
            "enabled unmuted retimed audio needs retime"
        );

        if let LayerParams::Audio(a) =
            &mut project.compositions.get_mut(&group_id).unwrap().tracks[0].layers[0].params
        {
            a.mute = true;
        }
        assert!(
            !needed(&project),
            "muted retimed audio does not need retime"
        );

        if let LayerParams::Audio(a) =
            &mut project.compositions.get_mut(&group_id).unwrap().tracks[0].layers[0].params
        {
            a.mute = false;
        }
        project.compositions.get_mut(&group_id).unwrap().tracks[0].layers[0].enabled = false;
        assert!(!needed(&project), "disabled layer does not need retime");

        project.compositions.get_mut(&group_id).unwrap().tracks[0].layers[0].enabled = true;
        project.compositions.get_mut(&group_id).unwrap().tracks[0].enabled = false;
        assert!(!needed(&project), "disabled track does not need retime");
    }
}
