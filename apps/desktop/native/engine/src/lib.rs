//! Host-driven picture production. See the crate README for the threading contract.
#![deny(unsafe_code, missing_docs)]

mod admission;
mod control;
pub mod cursor;
mod driver;
mod output;
mod plan;
mod renderer;
mod report;
mod source;
#[cfg(test)]
mod tests;
mod video;
mod wake;
#[cfg(windows)]
pub use video::interop::SharedOutput;
#[cfg(target_os = "macos")]
pub use video::iosurface::SharedOutput;
pub use weftcut_video::compositor::wgpu;

pub use admission::*;
pub use control::*;
pub use driver::Producer;
pub use output::*;
pub use plan::*;
pub use report::*;
pub use source::*;
pub use weftcut_color::ColorDesc;
pub use weftcut_playback::{Clock, Frame, MonoUs, Timing};
pub use weftcut_video::{
    compositor::OutputFormat, DecodePath, FrameDesc, PictureId, PictureWindow, PlaneLayout,
    Snapshot, Source,
};

use std::sync::{Arc, Mutex, MutexGuard};
use weftcut_playback as playback;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn next(serial: &mut u64) -> Result<u64, EndReason> {
    *serial = serial.checked_add(1).ok_or(EndReason::IdentityExhausted)?;
    Ok(*serial)
}

macro_rules! ids {
    ($($id:ident: $doc:literal),* $(,)?) => {
        $(
            #[doc = $doc]
            #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
            pub struct $id(std::num::NonZeroU64);

            impl $id {
                /// Validate a serial in its allocating authority's namespace.
                pub fn new(value: u64) -> Result<Self, ConfigError> {
                    std::num::NonZeroU64::new(value)
                        .map(Self)
                        .ok_or(ConfigError::ZeroIdentity)
                }

                /// Nonzero serial for logging or transport.
                pub fn get(self) -> u64 {
                    self.0.get()
                }
            }
        )*
    };
}

ids! {
    SessionId: "A process-unique stage attempt.",
    ParkId: "Idempotent retirement acknowledgement for one session.",
    PlanId: "A scene quote within a producer.",
    AdmissionId: "A single plan, picture or decoder question within a producer.",
    CreditId: "A concrete reservation issued by this governor.",
    OwnerId: "One incarnation of a decoder owner within a producer.",
    JobId: "One decoder operation within a producer.",
    ContentId: "One materialized frame within an owner incarnation.",
    OutputSetId: "One host binding generation within a producer.",
    Ticket: "Publication serial, unique for the entire producer lifetime.",
}
