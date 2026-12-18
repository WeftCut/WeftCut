use serde_json::{json, Value};
use std::{
    io::Write,
    process::{Command, Stdio},
};
use weftcut_video::Snapshot;

#[test]
fn worker_quotes_the_snapshot_before_any_file_access_and_waits_for_admission() {
    let project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_weftcut-video-host"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let packet = json!({"project":project, "paths":{"bars":"absent.mp4"}});
    writeln!(child.stdin.take().unwrap(), "{packet}").unwrap();
    // EOF instead of a grant must exit cleanly even on a host with no GPU.
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let plan: Value = serde_json::from_slice(&result.stdout).unwrap();
    let snapshot = Snapshot::from_project(&project, |id| Ok(id.into())).unwrap();
    let (width, height) = snapshot.size();
    assert_eq!(
        plan,
        json!({"type":"plan","width":width,"height":height,
        "inputs":snapshot.demand().decoder_sizes,"sceneBytes":snapshot.demand().scene_bytes})
    );
}
