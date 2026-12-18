//! Replay composition timestamps from a trusted, validated project without a viewer.

fn main() -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::{json, Value};
    use std::{fs::File, io::Write, path::PathBuf, sync::Arc, time::Instant};
    use weftcut_engine::video::{Budget, OutputFormat, Renderer};
    use weftcut_host::configured_backend;
    use weftcut_playback::Session;
    use weftcut_video::Snapshot;

    let mut args = std::env::args_os().skip(1);
    let file = PathBuf::from(args.next().ok_or("expected project.wcpr")?).canonicalize()?;
    let folder = file.parent().ok_or("no project folder")?;
    let out = args.next().ok_or("expected output.rgba or -")?;
    let times: Vec<i64> = args
        .map(|s| s.to_string_lossy().parse())
        .collect::<Result<_, _>>()?;
    if times.is_empty() {
        return Err("expected timestamps in microseconds".into());
    }
    let project: Value = serde_json::from_reader(File::open(&file)?)?;
    let snapshot = Arc::new(Snapshot::from_project(&project, |key| {
        let relative = project["media_pool"][key]["path_rel"]
            .as_str()
            .ok_or("missing media path")?;
        let path = folder
            .join(relative)
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if !path.starts_with(folder) || !path.is_file() {
            return Err("expected local project media".into());
        }
        Ok(path)
    })?);
    let session = Session::new(snapshot.clone(), snapshot.grid());
    let mut budget = Budget {
        workers: 2,
        decoders: 2,
        pixels: 2 * 3840 * 2160,
        texture_bytes: 256 << 20,
    };
    let mut renderer = Renderer::open(
        snapshot,
        &mut budget,
        None,
        configured_backend()?,
        OutputFormat::Rgba8,
    )?;
    for (i, &us) in times.iter().enumerate() {
        let request = session.inspect(us);
        let start = Instant::now();
        let picture = renderer.render(&request, || false)?.ok_or("cancelled")?;
        let elapsed = start.elapsed().as_micros();
        let pts: Vec<_> = picture
            .selections
            .iter()
            .map(|s| json!([s.id, s.source_us, s.pts_us]))
            .collect();
        println!(
            "{}",
            json!({"positionUs":picture.position_us,"renderUs":elapsed,"sources":pts})
        );
        if i + 1 == times.len() && out != "-" {
            let bytes = picture.read_rgba()?;
            File::create_new(&out)?.write_all(&bytes)?;
        }
    }
    Ok(())
}
