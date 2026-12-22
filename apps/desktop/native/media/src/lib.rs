#[cfg(windows)]
pub mod d3d11;
#[cfg(windows)]
pub mod d3d11_convert;
pub mod gop;
pub mod media_time;
pub mod seek_retry;
pub mod software;
pub mod stream;

pub fn ffmpeg_versions() -> (String, String) {
    (
        ffmpeg_next::codec::version().to_string(),
        ffmpeg_next::util::version().to_string(),
    )
}
