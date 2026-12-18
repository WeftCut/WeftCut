use std::error::Error;
use std::sync::Arc;
use weftcut_engine::video::Backend;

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
