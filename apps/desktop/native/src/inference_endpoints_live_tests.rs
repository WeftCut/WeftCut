//! Opt-in tests at real OpenAI-compatible servers (#69): whisper.cpp's
//! `whisper-server` for transcription and llama.cpp's `llama-server` for
//! description, both started here as children of the test (`kill_on_drop`), so
//! nothing outlives a run. Inputs are synthetic: a speech WAV the caller renders
//! (any TTS) and a generated video, never project media.
//!
//! Environment (all paths):
//! - `WEFTCUT_WHISPER_SERVER`, `WEFTCUT_WHISPER_MODEL`, `WEFTCUT_SPEECH_SHORT_WAV`
//!   (under ten minutes) and `WEFTCUT_SPEECH_LONG_WAV` (over ten minutes); both
//!   WAVs end on a sentence containing "pineapple".
//! - `WEFTCUT_LLAMA_SERVER`, `WEFTCUT_VLM_MODEL`, `WEFTCUT_VLM_MMPROJ`,
//!   `WEFTCUT_SCENES_MP4`.
//!
//! `WEFTCUT_SCENES_MP4` shows four 16 s scenes reading APPLE, BICYCLE, CASTLE
//! and DOLPHIN.
//!
//! Run with `cargo test --lib --features test-noop -- --ignored live_endpoint`.
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::compute_jobs::ModelPhase;

fn installed(name: &str) -> PathBuf {
    std::env::var_os(name)
        .unwrap_or_else(|| panic!("set {name}"))
        .into()
}

/// A real machine's admission limits, through the same entry point the app's
/// resource settings use: the defaults of a bare test process (1 GiB of working
/// memory) refuse any local model before it starts.
pub(crate) fn generous_limits() {
    crate::resources::resources_configure(
        serde_json::json!({
            "cpu_threads": 12,
            "task_threads": 6,
            "background_jobs": 2,
            "work_mib": 16_000,
            "disk_cache_mib": 2048,
            "background_playback": false,
        })
        .to_string(),
    )
    .expect("limits");
}

/// A loopback port free a moment ago, for a server the test starts; a fixed
/// port collides with whatever else the machine runs.
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a free loopback port")
        .port()
}

/// Start `program` and wait until `ready_url` answers 200 (llama-server says 503
/// while it loads). The child dies with the returned handle.
async fn serve(
    program: PathBuf,
    args: &[String],
    ready_url: &str,
    within: Duration,
) -> tokio::process::Child {
    let child = tokio::process::Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn server");
    let started = Instant::now();
    loop {
        let up = crate::inference::http::shared_client()
            .get(ready_url)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success());
        if up {
            return child;
        }
        assert!(
            started.elapsed() < within,
            "{ready_url} not ready within {within:?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// llama-server with the vision model on `port`, ready to answer.
async fn llama_server(port: u16) -> tokio::process::Child {
    let args = [
        "-m".to_string(),
        installed("WEFTCUT_VLM_MODEL").display().to_string(),
        "--mmproj".into(),
        installed("WEFTCUT_VLM_MMPROJ").display().to_string(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "-c".into(),
        "16384".into(),
    ];
    serve(
        installed("WEFTCUT_LLAMA_SERVER"),
        &args,
        &format!("http://127.0.0.1:{port}/health"),
        Duration::from_secs(600),
    )
    .await
}

#[tokio::test]
#[ignore = "whisper-server, a whisper model and speech WAVs required"]
async fn live_endpoint_whisper_server_transcribes_short_and_long_audio() {
    use crate::speech::{
        backends::endpoint::OpenAiCompatTranscriber,
        split::{piece_secs, transcribe_network, SEARCH_SECS},
        transcriber::TranscribeRequest,
        SpeechBackend,
    };
    let port = free_port();
    let args = [
        "-m".to_string(),
        installed("WEFTCUT_WHISPER_MODEL").display().to_string(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "--inference-path".into(),
        "/v1/audio/transcriptions".into(),
        "-t".into(),
        "6".into(),
    ];
    let _server = serve(
        installed("WEFTCUT_WHISPER_SERVER"),
        &args,
        &format!("http://127.0.0.1:{port}/"),
        Duration::from_secs(120),
    )
    .await;
    let piece = piece_secs(SpeechBackend::ByoEndpoint).unwrap();
    let engine = OpenAiCompatTranscriber::new(
        format!("http://127.0.0.1:{port}/v1/audio/transcriptions"),
        None,
        None,
        None,
    );

    for (var, min_pieces) in [
        ("WEFTCUT_SPEECH_SHORT_WAV", 1),
        ("WEFTCUT_SPEECH_LONG_WAV", 2),
    ] {
        let phases = Mutex::new(Vec::new());
        let observe = |p: ModelPhase| phases.lock().unwrap().push(p);
        let started = Instant::now();
        let transcript = transcribe_network(
            &engine,
            TranscribeRequest {
                audio_path: installed(var),
                language: Some("en".into()),
                want_word_timing: true,
            },
            piece,
            &observe,
        )
        .await
        .unwrap_or_else(|e| panic!("{var}: {e}"));
        let text: String = transcript
            .segments
            .iter()
            .map(|s| s.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        let last = transcript.segments.last().expect("segments");
        println!(
            "{var}: {} segments in {:?}, word_timing {:?}, language {:?}, last [{} .. {}] {:?}, phases {:?}",
            transcript.segments.len(),
            started.elapsed(),
            transcript.word_timing,
            transcript.language,
            last.t_start_us,
            last.t_end_us,
            last.text,
            phases.lock().unwrap(),
        );
        assert!(
            text.to_lowercase().contains("pineapple"),
            "{var}: the closing sentence must be transcribed: {text}"
        );
        // Times are on the whole WAV's clock and never run backwards.
        for pair in transcript.segments.windows(2) {
            assert!(pair[1].t_start_us >= pair[0].t_start_us, "{var}: order");
        }
        let pieces = phases
            .lock()
            .unwrap()
            .iter()
            .filter(|p| matches!(p, ModelPhase::Inferring { done: Some(_), .. }))
            .count()
            .max(1);
        assert!(pieces >= min_pieces, "{var}: {pieces} pieces");
        if min_pieces > 1 {
            // The closing sentence sits after the first cut, which lands no
            // earlier than SEARCH_SECS before the piece length: shifted, not
            // restarted at zero.
            let first_cut_us = ((piece - SEARCH_SECS) * 1_000_000) as i64;
            let closing = transcript
                .segments
                .iter()
                .find(|s| s.text.to_lowercase().contains("pineapple"))
                .unwrap();
            assert!(
                closing.t_start_us > first_cut_us,
                "{var}: closing sentence at {} us",
                closing.t_start_us
            );
        }
    }
}

#[tokio::test]
#[ignore = "llama-server, a vision model + projector and a test video required"]
async fn live_endpoint_llama_server_describes_jpeg_frames() {
    use crate::vlm::{
        describer::{DescribeRequest, Focus, Language, SceneDescriber},
        endpoint::OpenAiCompatDescriber,
        frame_extract::{plan_anchors, sample_frames},
        parser::parse_raw,
        VlmBackend,
    };
    generous_limits();
    let port = free_port();
    let _server = llama_server(port).await;

    let dir = tempfile::tempdir().unwrap();
    let anchors = plan_anchors(0, 16_000_000, 1.0);
    let frames = sample_frames(
        &installed("WEFTCUT_SCENES_MP4"),
        0,
        dir.path(),
        &anchors,
        |_| {},
        |_| {},
    )
    .await
    .expect("sample frames");
    assert!(frames
        .iter()
        .all(|f| f.path.extension().is_some_and(|e| e == "jpg")));
    let request = DescribeRequest {
        frames,
        focus: Focus::General,
        language: Language::default(),
        task: crate::vlm::Task::Timeline,
    };
    // The request timeout is `vlm::endpoint`'s silent-server test, not a
    // race against a real model here.
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
    let patient =
        OpenAiCompatDescriber::new(url, None, "qwen3-vl".into(), VlmBackend::ByoEndpoint, None);
    let started = Instant::now();
    let raw = patient.describe(request).await.expect("describe");
    let segments = parse_raw(raw).expect("parse");
    println!("{} segments in {:?}", segments.len(), started.elapsed());
    for s in &segments {
        println!(
            "  [{} .. {}] {} {:?}",
            s.src_start_us, s.src_end_us, s.text, s.tags
        );
    }
    assert!(!segments.is_empty());
    let all = segments
        .iter()
        .map(|s| format!("{} {}", s.text, s.tags.join(" ")))
        .collect::<String>()
        .to_lowercase();
    assert!(
        all.contains("apple") || all.contains("red"),
        "the first scene reads APPLE on red: {all}"
    );
}

/// `describe_clip` end to end over a 64 s video of four 16 s scenes: at 1 fps
/// and 16 frames a request it takes four requests, two in flight, and each
/// chunk's prose lands on its own scene. A second call is a cache hit.
#[cfg(feature = "mcp")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "llama-server, a vision model + projector and a four-scene test video required"]
async fn live_endpoint_describe_clip_chunks_a_long_window() {
    generous_limits();
    let port = free_port();
    let server = llama_server(port).await;
    describe_four_scenes(
        "byo_endpoint",
        serde_json::json!({
            "kind": "endpoint", "url": format!("http://127.0.0.1:{port}/v1/chat/completions"),
            "model": "qwen3-vl", "frames_per_request": 16, "concurrency": 2,
        }),
        Some(server),
    )
    .await;
}

/// The same four scenes through the local sidecar: one 16-frame chunk at a
/// time, the model loaded per chunk.
#[cfg(feature = "mcp")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "llama-mtmd-cli, a vision model + projector and a four-scene test video required"]
async fn live_local_describe_clip_chunks_a_long_window() {
    generous_limits();
    describe_four_scenes(
        "qwen3_vl",
        serde_json::json!({
            "kind": "local",
            "binary": installed("WEFTCUT_VLM_CLI"),
            "model": installed("WEFTCUT_VLM_MODEL"),
            "mmproj": installed("WEFTCUT_VLM_MMPROJ"),
        }),
        None,
    )
    .await;
}

/// Describe `WEFTCUT_SCENES_MP4` whole through `backend`, then assert each 16 s
/// scene got its own prose and that the same call again is a cache hit: it
/// samples no frame and runs no model, and with `server` stopped first, any
/// request it sent would fail the call.
#[cfg(feature = "mcp")]
async fn describe_four_scenes(
    backend_tag: &str,
    backend_config: serde_json::Value,
    server: Option<tokio::process::Child>,
) {
    use crate::state::{
        new_id, DecodeRoute, Layer, LayerParams, MediaItem, MediaKind, MediaMetadata,
        VideoClipParams,
    };
    let source_us = 64_000_000;
    let media = MediaItem {
        id: new_id(),
        label: None,
        path_abs: installed("WEFTCUT_SCENES_MP4"),
        path_rel: None,
        kind: MediaKind::Video,
        metadata: MediaMetadata {
            duration_us: Some(source_us),
            ..Default::default()
        },
        decode_route: DecodeRoute::Bypass,
        waveform_path: None,
        conform_path: None,
        thumbnails_dir: None,
        file_hash_blake3: new_id().to_string(),
        file_size: 0,
        file_mtime: 0,
        imported_at: chrono::Utc::now(),
    };
    let layer = Layer {
        id: new_id(),
        label: None,
        t_start_us: 0,
        t_end_us: source_us,
        enabled: true,
        locked: false,
        metadata: Default::default(),
        params: LayerParams::VideoClip(VideoClipParams {
            timing: Default::default(),
            media: media.id,
            src_in_us: 0,
            src_out_us: source_us,
            transform: Default::default(),
            opacity: Default::default(),
            crop: None,
            flip_h: false,
            flip_v: false,
            blend_mode: Default::default(),
            fade_in_us: 0,
            fade_out_us: 0,
        }),
        effects: Vec::new(),
    };
    let sink = std::sync::Arc::new(crate::events::VecEventSink::new());
    let backend = crate::napi_backend::Backend::new_for_test_with_sink(sink.clone());
    let backend = &backend;
    let args = serde_json::json!({
        "layer_id": layer.id.to_string(), "backend": backend_tag, "fps": 1.0,
        "layer": layer, "media": media,
        "vlm_config": { backend_tag: backend_config },
    });
    let call = |args: serde_json::Value| async move {
        let reply: serde_json::Value = serde_json::from_str(
            &backend
                .mcp_call_tool("describe_clip".into(), args.to_string())
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        serde_json::from_str::<serde_json::Value>(text).unwrap()
    };

    let started = Instant::now();
    let body = call(args.clone()).await;
    println!("{backend_tag}: described 64 s in {:?}", started.elapsed());
    // Four chunks: longer than one request, so the run ends in a summary.
    let summary = body["summary"].as_str().expect("summary").to_string();
    println!("  summary: {summary}");
    let segments = body["segments"].as_array().unwrap();
    for s in segments {
        println!(
            "  [{} .. {}] {} {}",
            s["src_start_us"], s["src_end_us"], s["text"], s["tags"]
        );
    }
    for (i, word) in ["apple", "bicycle", "castle", "dolphin"].iter().enumerate() {
        let (a, b) = (i as i64 * 16_000_000, (i as i64 + 1) * 16_000_000);
        let inside: Vec<_> = segments
            .iter()
            // By midpoint: the view closes a segment's one-frame gap to the
            // next, so its end may reach just past its scene.
            .filter(|s| {
                let mid =
                    (s["src_start_us"].as_i64().unwrap() + s["src_end_us"].as_i64().unwrap()) / 2;
                (a..b).contains(&mid)
            })
            .collect();
        assert!(!inside.is_empty(), "no segment inside scene {i} [{a}, {b}]");
        let prose = inside
            .iter()
            .map(|s| format!("{} {}", s["text"], s["tags"]))
            .collect::<String>()
            .to_lowercase();
        assert!(
            prose.contains(word),
            "scene {i} should read {word}: {prose}"
        );
    }

    if let Some(mut server) = server {
        server.kill().await.expect("stop the server");
    }
    let mut again_args = args.clone();
    again_args["job_id"] = serde_json::json!("again");
    let again = call(again_args).await;
    assert_eq!(again["segments"].as_array().unwrap(), segments, "cache hit");
    assert_eq!(again["summary"].as_str(), Some(summary.as_str()));
    let work: Vec<_> = sink
        .events
        .lock()
        .unwrap()
        .iter()
        .filter(|(name, p)| {
            name == crate::events::EVENT_COMPUTE_JOB_PHASE && p["job_id"] == "again"
        })
        .filter_map(|(_, p)| p["phase"]["kind"].as_str().map(str::to_owned))
        .filter(|kind| ["extracting", "loading_model", "inferring"].contains(&kind.as_str()))
        .collect();
    assert!(
        work.is_empty(),
        "a cache hit samples and runs nothing: {work:?}"
    );
}
