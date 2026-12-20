use std::{error::Error, sync::Arc};
use weftcut_video::{FrameDesc, Source};

pub type SourceResult<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

/// How a factory transfers decoded pictures to the renderer.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameTransport {
    /// Tightly packed planes are uploaded by the compositor.
    Planes,
    /// A shared texture is imported on the adapter that owns the decoder.
    #[cfg(windows)]
    SharedTexture,
}

/// The frame representation and metadata established when a source opens.
pub enum FrameSourceDesc {
    /// Plane dimensions, layout and colour description.
    Planes(FrameDesc),
    #[cfg(windows)]
    /// A duplicated texture handle and the adapter that can open it.
    SharedTexture {
        size: (u32, u32),
        handle: std::os::windows::io::OwnedHandle,
        adapter_luid: String,
    },
}

/// A decoder and its transport description, both created on the owner thread.
pub struct OpenedFrameSource {
    pub source: Box<dyn FrameSource>,
    pub description: FrameSourceDesc,
}

/// Frame payload associated with the source's open-time description.
pub enum FrameData {
    /// Shared ownership avoids copying plane bytes when a frame crosses to the renderer.
    Planes(Arc<Vec<u8>>),
    /// The source updated the texture described when it opened.
    SharedTexture,
}

/// One selected frame; `pts_us` is normalized source time in microseconds.
pub struct SourceFrame {
    pub pts_us: i64,
    pub data: FrameData,
}

/// A per-clip cursor used only on the thread that opened it.
pub trait FrameSource {
    /// Select the frame with the greatest PTS at or before `source_us`.
    /// Cancellation returns `Ok(None)`; absence of such a frame is an error.
    fn frame_at_or_before(
        &mut self,
        source_us: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> SourceResult<Option<SourceFrame>>;
}

/// A thread-safe factory whose sources are opened and used on their owner thread.
pub trait FrameSourceFactory: Send + Sync {
    /// Declare transport before a source is opened, for resource admission.
    fn transport(&self) -> FrameTransport;

    /// Refuse a source whose decode path cannot use this worker's factory.
    fn can_carry(&self, source: &Source) -> Result<(), String>;

    /// Open one clip source and return its transport description.
    fn open(&self, source: &Source) -> SourceResult<OpenedFrameSource>;
}
