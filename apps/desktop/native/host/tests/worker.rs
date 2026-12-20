use serde_json::{json, Value};
use std::{
    io::Write,
    process::{Command, Stdio},
};
use weftcut_host::plan_project;

#[test]
fn worker_quotes_the_snapshot_before_any_file_access_and_waits_for_admission() {
    let project = carried_project();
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

/// The snapshot with its source on the path this OS's default worker carries.
fn carried_project() -> Value {
    #[allow(unused_mut)]
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    #[cfg(windows)]
    {
        project["media_pool"]["bars"]["decode_path"] = json!({"lane":"d3d11va"});
    }
    project
}

#[test]
fn a_path_the_worker_does_not_carry_is_refused_before_the_plan_and_any_file_access() {
    let mut project: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let reason = if cfg!(windows) {
        "shared-texture transport does not carry sw"
    } else {
        project["media_pool"]["bars"]["decode_path"] = json!({"lane":"d3d11va"});
        "planes transport does not carry d3d11va"
    };
    let mut child = Command::new(env!("CARGO_BIN_EXE_weftcut-video-host"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let packet = json!({"project":project, "paths":{"bars":"absent.mp4"}});
    writeln!(child.stdin.take().unwrap(), "{packet}").unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let response: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(response, json!({"type":"unsupported","reason":reason}));
}

#[test]
fn planning_and_adapter_errors_keep_the_unsupported_reply() {
    let mut invalid: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    invalid.as_object_mut().unwrap().remove("root_id");
    let mut planner_rejected: Value =
        serde_json::from_str(include_str!("../../video/tests/snapshot.json")).unwrap();
    let root_id = planner_rejected["root_id"].as_str().unwrap().to_owned();
    let layers = planner_rejected["compositions"][root_id.clone()]["tracks"][0]["layers"]
        .as_array()
        .unwrap();
    let layer = layers[0].clone();
    planner_rejected["compositions"][root_id]["tracks"][0]["layers"] = json!(vec![layer; 65_537]);

    for (project, reason) in [
        (invalid, "invalid project packet: expected string"),
        (
            planner_rejected,
            "planner rejected description: expanded scene too large",
        ),
    ] {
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
        assert_eq!(response["type"], "unsupported");
        assert_eq!(response["reason"], reason);
    }
}
