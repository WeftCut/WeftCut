use std::error::Error;
use weftcut_engine::video::Backend;

pub fn configured_backend() -> Result<Backend, Box<dyn Error>> {
    #[cfg(windows)]
    if std::env::var("WEFTCUT_NATIVE_VIDEO").as_deref() != Ok("copy") {
        return Ok(Backend::Shared);
    }
    let accel = weftcut_media::software::parse_decode_accel(
        std::env::var("WEFTCUT_VIDEO_DECODER").ok().as_deref(),
    )
    .map_err(std::io::Error::other)?;
    let require_hw = std::env::var("WEFTCUT_REQUIRE_HW").is_ok_and(|value| value == "1");
    Ok(Backend::Copy { accel, require_hw })
}
