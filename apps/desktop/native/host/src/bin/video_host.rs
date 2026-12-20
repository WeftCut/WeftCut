//! Private inspection and Viewer worker for actor snapshots. Decoder
//! allocation follows the host grant. EOF retires the whole session.

fn main() -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::{json, Value};
    use std::{
        io::{self, Write},
        sync::Arc,
        time::Instant,
    };
    use weftcut_engine::video::{Budget, OutputFormat, Renderer};
    use weftcut_host::{configured_backend, plan_project};
    use weftcut_playback::Session;

    if std::env::args().nth(1).as_deref() == Some("--viewer") {
        return viewer::run();
    }
    let mut input = io::stdin().lines();
    let mut output = io::stdout().lock();
    let mut send = |value: Value| -> io::Result<()> {
        writeln!(output, "{value}")?;
        output.flush()
    };
    let packet: Value = serde_json::from_str(&input.next().ok_or("missing snapshot")??)?;
    let snapshot = match plan_project(&packet["project"], |id| {
        packet["paths"][id]
            .as_str()
            .map(Into::into)
            .ok_or_else(|| "unresolved media".into())
    }) {
        Ok(s) => Arc::new(s),
        Err(error) => {
            eprintln!("[native-video] unsupported project: {error}");
            return Ok(send(
                json!({"type":"unsupported", "reason":error.to_string()}),
            )?);
        }
    };
    drop(packet);
    let backend = configured_backend()?;
    if let Some(reason) = backend.refusal(&snapshot) {
        eprintln!("[native-video] unsupported stage: {reason}");
        return Ok(send(json!({"type":"unsupported", "reason":reason}))?);
    }
    let (width, height) = snapshot.size();
    let demand = snapshot.demand();
    send(
        json!({"type":"plan","width":width,"height":height,"sceneBytes":demand.scene_bytes,"inputs":demand.decoder_sizes}),
    )?;
    let Some(line) = input.next() else {
        return Ok(());
    };
    let grant: Value = serde_json::from_str(&line?)?;
    let mut budget = Budget {
        workers: serde_json::from_value(grant["workers"].clone())?,
        decoders: serde_json::from_value(grant["decoders"].clone())?,
        pixels: serde_json::from_value(grant["pixels"].clone())?,
        texture_bytes: serde_json::from_value(grant["textureBytes"].clone())?,
    };
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let mut renderer = Renderer::open(snapshot, &mut budget, None, backend, OutputFormat::Rgba8)?;
    send(json!({"type":"ready"}))?;
    for line in input {
        let us: i64 = serde_json::from_str(&line?)?;
        let request = session.inspect(us);
        let start = Instant::now();
        let picture = renderer.render(&request, || false)?.ok_or("cancelled")?;
        let render_us = start.elapsed().as_micros();
        let sources: Vec<_> = picture
            .selections
            .iter()
            .map(|s| {
                json!({
                    "id":s.id, "sourceUs":s.source_us,"ptsUs":s.pts_us
                })
            })
            .collect();
        send(
            json!({"type":"frame", "positionUs":picture.position_us,"renderUs":render_us,"sources":sources}),
        )?;
    }
    Ok(())
}

#[path = "viewer/mod.rs"]
mod viewer;
