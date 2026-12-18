use std::error::Error;
use std::sync::Arc;
use weftcut_engine::video::Backend;
use weftcut_video::Snapshot;

#[derive(Debug)]
pub enum PlanError {
    Project(weftcut_project::Error),
    Planner(String),
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Project(weftcut_project::Error::Refused(reason)) => {
                write!(f, "project refused: {reason}")
            }
            Self::Project(weftcut_project::Error::Invalid(reason)) => {
                write!(f, "invalid project packet: {reason}")
            }
            Self::Planner(reason) => write!(f, "planner rejected description: {reason}"),
        }
    }
}

impl Error for PlanError {}

pub fn plan_project(
    project: &serde_json::Value,
    resolve: impl FnMut(&str) -> std::result::Result<std::path::PathBuf, String>,
) -> std::result::Result<Snapshot, PlanError> {
    let description = weftcut_project::describe(project, resolve).map_err(PlanError::Project)?;
    Snapshot::new(&description).map_err(|error| PlanError::Planner(error.to_string()))
}

pub mod frame_source;

pub fn configured_backend() -> Result<Backend, Box<dyn Error>> {
    #[cfg(windows)]
    if std::env::var("WEFTCUT_NATIVE_VIDEO").as_deref() != Ok("copy") {
        return Ok(Backend::new(
            Arc::new(frame_source::SharedFrameSourceFactory),
            false,
        ));
    }
    let accel = weftcut_media::software::parse_decode_accel(
        std::env::var("WEFTCUT_VIDEO_DECODER").ok().as_deref(),
    )
    .map_err(std::io::Error::other)?;
    let require_hw = std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1");
    Ok(Backend::new(
        Arc::new(frame_source::FfmpegFrameSourceFactory::new(accel)),
        require_hw,
    ))
}
