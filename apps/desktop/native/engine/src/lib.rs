pub mod serve;
pub mod video;

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
pub(crate) fn test_require_hw() -> bool {
    std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1")
}

#[cfg(test)]
pub(crate) fn test_snapshot(
    project: &serde_json::Value,
    resolve: impl FnMut(&str) -> std::result::Result<std::path::PathBuf, String>,
) -> weftcut_video::Snapshot {
    let description = weftcut_project::describe(project, resolve).unwrap();
    weftcut_video::Snapshot::new(&description).unwrap()
}

#[cfg(test)]
mod colour_chain_test;
#[cfg(test)]
mod frame_source_test;
