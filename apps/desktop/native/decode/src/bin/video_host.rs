//! A private main-process worker for one immutable actor revision. Decoder
//! allocation follows the host grant. EOF retires the whole session.

#[cfg(not(windows))]
fn main() {
    eprintln!("The native video producer requires Windows.");
}

#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::{json, Value};
    use std::{
        io::{self, Write},
        sync::Arc,
        time::Instant,
    };
    use weftcut_native_decode::video::{Budget, Renderer};
    use weftcut_playback::Session;
    use weftcut_video::Snapshot;

    let mut input = io::stdin().lines();
    let mut output = io::stdout().lock();
    let mut send = |value: Value| -> io::Result<()> {
        writeln!(output, "{value}")?;
        output.flush()
    };
    let packet: Value = serde_json::from_str(&input.next().ok_or("missing snapshot")??)?;
    let snapshot = match Snapshot::from_project(&packet["project"], |id| {
        packet["paths"][id]
            .as_str()
            .map(Into::into)
            .ok_or_else(|| "unresolved media".into())
    }) {
        Ok(s) => Arc::new(s),
        Err(_) => return Ok(send(json!({"type":"unsupported"}))?),
    };
    drop(packet);
    let (width, height) = snapshot.size();
    let demand = snapshot.demand();
    send(json!({"type":"plan","width":width,"height":height,"inputs":demand.decoder_sizes}))?;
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
    let mut renderer = Renderer::open(snapshot, &mut budget)?;
    if let Some(slot) = grant.get("viewer") {
        use std::os::windows::io::AsHandle;
        use weftcut_playback::{Observation, Step, Update};
        let handle = viewer_handle(slot)?;
        renderer.attach_output(handle.as_handle())?;
        let mut session = session;
        session.attach(0);
        let mut reading = None;
        send(json!({"type":"ready"}))?;
        for line in input {
            // The preload sends the next observation only after the previous
            // read barrier. A disconnected reader retires the entire slot.
            if let Some(frame) = reading.take() {
                assert!(session.release(frame));
            }
            let sample: Value = serde_json::from_str(&line?)?;
            let observed_us = sample["observedUs"].as_i64().ok_or("missing time")?;
            let anchor = Observation {
                epoch: sample["epoch"].as_u64().ok_or("missing epoch")?,
                audible_us: sample["audibleUs"].as_i64().ok_or("missing position")?,
                observed_us,
                playing: true,
            };
            if session.observe(anchor, observed_us) == Update::Rejected {
                return Err("invalid clock sample".into());
            }
            // Schedule for the next display tick in the sender's clock domain.
            // The Viewer checks the actual audio position again before display.
            let target = observed_us
                + sample["leadUs"]
                    .as_i64()
                    .ok_or("missing lead")?
                    .clamp(0, 100_000);
            let Step::Render { frame, request } = session.poll(target) else {
                send(json!({"type":"hold"}))?;
                continue;
            };
            renderer.render(&request, || false)?.ok_or("cancelled")?;
            renderer.publish()?;
            if !session.finish(frame, target) || session.take(target) != Some(frame) {
                return Err("lost viewer slot".into());
            }
            reading = Some(frame);
            send(json!({"type":"picture","positionUs":frame.position_us()}))?;
        }
        return Ok(());
    }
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

#[cfg(windows)]
fn viewer_handle(
    slot: &serde_json::Value,
) -> Result<std::os::windows::io::OwnedHandle, Box<dyn std::error::Error>> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::{
        Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE},
        System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE},
    };
    let pid = serde_json::from_value(slot["pid"].clone())?;
    let raw: usize = slot["handle"].as_str().ok_or("missing handle")?.parse()?;
    // SAFETY: Main holds the texture through worker exit. Both newly opened
    // handles are owned locally. The source handle stays with the sender.
    unsafe {
        let parent = OwnedHandle::from_raw_handle(OpenProcess(PROCESS_DUP_HANDLE, false, pid)?.0);
        let mut local = HANDLE::default();
        DuplicateHandle(
            HANDLE(parent.as_raw_handle()),
            HANDLE(raw as _),
            GetCurrentProcess(),
            &mut local,
            0,
            false,
            DUPLICATE_SAME_ACCESS,
        )?;
        Ok(OwnedHandle::from_raw_handle(local.0))
    }
}
