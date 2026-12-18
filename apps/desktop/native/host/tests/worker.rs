use serde_json::{json, Value};
use std::{
    io::Write,
    process::{Command, Stdio},
};
use weftcut_host::plan_project;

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
    let snapshot = plan_project(&project, |id| Ok(id.into())).unwrap();
    let (width, height) = snapshot.size();
    assert_eq!(
        plan,
        json!({"type":"plan","width":width,"height":height,
        "inputs":snapshot.demand().decoder_sizes,"sceneBytes":snapshot.demand().scene_bytes})
    );
}

#[test]
fn planning_and_adapter_errors_keep_the_unsupported_reply() {
    let mut invalid: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    invalid.as_object_mut().unwrap().remove("root_id");
    let mut rejected: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    rejected["media_pool"]["bars"]["metadata"]["video"]["width"] = json!(0);

    for project in [invalid, rejected] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_weftcut-video-host"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let packet = json!({"project":project,"paths":{"bars":"source.mp4"}});
        writeln!(child.stdin.take().unwrap(), "{packet}").unwrap();
        let result = child.wait_with_output().unwrap();
        assert!(result.status.success());
        let response: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(response, json!({"type":"unsupported"}));
    }
}
