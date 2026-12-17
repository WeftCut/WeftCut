//! One headless preview session, driven by observations of the audio clock.
//! Call `poll` on the producer after each control event, completion or deadline.
//! All host times are nonnegative microseconds on one monotonic clock.

mod clock;

pub use clock::{Direction, Observation, Update};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use weftcut_eval::{frame_index_round, frame_round_start_us, time_us_at_frame, US_PER_SEC};

/// One viewer lease, one replaceable output and one write. Obsolete writes
/// keep their slots until the decoder or GPU signals completion.
pub const SLOT_COUNT: usize = 3;

#[derive(Clone, Copy, Debug)]
pub struct Grid {
    num: u32,
    den: u32,
    last: i64,
}

impl Grid {
    /// The project duration is an exclusive boundary on the composition grid.
    pub fn new(num: u32, den: u32, duration_us: i64) -> Option<Self> {
        if num == 0 || den == 0 || num as i64 > US_PER_SEC * den as i64 || duration_us <= 0 {
            return None;
        }
        let count = frame_index_round(duration_us, num, den);
        if count == 0 || time_us_at_frame(count, num, den) != duration_us {
            return None;
        }
        Some(Self {
            num,
            den,
            last: count - 1,
        })
    }

    pub fn contains(self, us: i64) -> bool {
        self.time(self.index(us)) == us
    }

    fn index(self, us: i64) -> i64 {
        frame_index_round(us, self.num, self.den).clamp(0, self.last)
    }

    fn time(self, index: i64) -> i64 {
        time_us_at_frame(index, self.num, self.den)
    }
}

/// The snapshot contains immutable render inputs. Decoder cursors and
/// temporal history belong to the renderer consuming the request.
pub struct Request<T> {
    pub snapshot: Arc<T>,
    pub position_us: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Frame {
    session: u64,
    generation: u64,
    serial: u64,
    slot: usize,
    position_us: i64,
}

impl Frame {
    pub fn slot(self) -> usize {
        self.slot
    }
    pub fn position_us(self) -> i64 {
        self.position_us
    }
    /// Reset preview decoder and effect history across discontinuities.
    pub fn generation(self) -> u64 {
        self.generation
    }
}

#[must_use]
pub enum Step<T> {
    Render {
        frame: Frame,
        request: Request<T>,
    },
    /// Absolute deadline, interruptible by a control event or completion.
    WakeAt(i64),
    Idle,
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    pub published: u64,
    pub replaced: u64,
    pub cancelled: u64,
    /// Frame windows skipped between dispatches while continuously attached.
    pub skipped: u64,
    /// Completed after the clock had already selected a different frame.
    pub late: u64,
    pub recovery_us: Option<i64>,
}

pub struct Session<T> {
    id: u64,
    snapshot: Arc<T>,
    grid: Grid,
    clock: clock::Clock,
    attached: bool,
    recovering_since: Option<i64>,
    generation: u64,
    serial: u64,
    writing: [Option<Frame>; SLOT_COUNT],
    ready: Option<Frame>,
    borrowed: Option<Frame>,
    published_us: Option<i64>,
    last_dispatch: Option<i64>,
    stats: Stats,
}

impl<T> Session<T> {
    /// Starts detached and paused at zero.
    pub fn new(snapshot: Arc<T>, grid: Grid) -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        Self {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            snapshot,
            grid,
            clock: clock::Clock::default(),
            attached: false,
            recovering_since: None,
            generation: 0,
            serial: 0,
            writing: [None; SLOT_COUNT],
            ready: None,
            borrowed: None,
            published_us: None,
            last_dispatch: None,
            stats: Stats::default(),
        }
    }

    pub fn stats(&self) -> Stats {
        self.stats
    }

    pub fn position_us(&self, now: i64) -> i64 {
        self.grid.time(self.grid.index(self.predicted_us(now)))
    }

    /// Unsnapped estimate for comparison with an incoming audio sample.
    pub fn predicted_us(&self, now: i64) -> i64 {
        self.clock.position(now)
    }

    pub fn observe(&mut self, a: Observation, now: i64) -> Update {
        self.observe_direction(a, now, Direction::Forward)
    }

    pub fn observe_direction(&mut self, a: Observation, now: i64, direction: Direction) -> Update {
        let update = self.clock.observe(a, now, direction);
        if update == Update::Discontinuity {
            self.invalidate();
        }
        update
    }

    pub fn replace_snapshot(&mut self, snapshot: Arc<T>, grid: Grid) {
        self.snapshot = snapshot;
        self.grid = grid;
        self.invalidate();
    }

    pub fn attach(&mut self, now: i64) {
        if !self.attached {
            self.attached = true;
            self.recovering_since = Some(now);
            self.stats.recovery_us = None;
        }
    }

    pub fn detach(&mut self) {
        if self.attached {
            self.attached = false;
            self.recovering_since = None;
            self.invalidate();
        }
    }

    fn invalidate(&mut self) {
        self.generation += 1;
        self.published_us = None;
        self.last_dispatch = None;
        self.ready = None;
    }

    /// Render with a separate cursor. This request owns no preview slot.
    pub fn inspect(&self, us: i64) -> Request<T> {
        Request {
            snapshot: self.snapshot.clone(),
            position_us: self.grid.time(self.grid.index(us)),
        }
    }

    pub fn poll(&mut self, now: i64) -> Step<T> {
        if !self.attached
            || self
                .writing
                .iter()
                .flatten()
                .any(|f| f.generation == self.generation)
        {
            return Step::Idle;
        }
        let index = self.grid.index(self.predicted_us(now));
        let position_us = self.grid.time(index);
        if self.published_us == Some(position_us) {
            let reverse = self.clock.direction == Direction::Reverse;
            if index == if reverse { 0 } else { self.grid.last } {
                return Step::Idle;
            }
            // At a half-frame tie the higher index still owns the sample.
            let boundary = if reverse {
                frame_round_start_us(index, self.grid.num, self.grid.den) - 1
            } else {
                frame_round_start_us(index + 1, self.grid.num, self.grid.den)
            };
            return self
                .clock
                .deadline(boundary)
                .map_or(Step::Idle, Step::WakeAt);
        }
        let Some(slot) = (0..SLOT_COUNT).find(|&i| {
            self.writing[i].is_none()
                && self.borrowed.is_none_or(|f| f.slot != i)
                && self.ready.is_none_or(|f| f.slot != i)
        }) else {
            return Step::Idle;
        };

        if let Some(prev) = self.last_dispatch.replace(index) {
            let step = if self.clock.direction == Direction::Reverse {
                prev - index
            } else {
                index - prev
            };
            self.stats.skipped += (step - 1).max(0) as u64;
        }
        self.serial += 1;
        let frame = Frame {
            session: self.id,
            generation: self.generation,
            serial: self.serial,
            slot,
            position_us,
        };
        self.writing[slot] = Some(frame);
        Step::Render {
            frame,
            request: Request {
                snapshot: self.snapshot.clone(),
                position_us,
            },
        }
    }

    /// Check before expensive decode steps and before submitting a GPU write.
    pub fn is_current(&self, frame: Frame, now: i64) -> bool {
        self.writing[frame.slot] == Some(frame)
            && frame.generation == self.generation
            && frame.position_us == self.position_us(now)
    }

    /// Release a failed or cancelled write only after it has stopped using the slot.
    pub fn abandon(&mut self, frame: Frame) -> bool {
        if self.writing[frame.slot] != Some(frame) {
            return false;
        }
        self.writing[frame.slot] = None;
        self.stats.cancelled += 1;
        true
    }

    /// Called after the output fence. A late completion frees only its own slot.
    pub fn finish(&mut self, frame: Frame, now: i64) -> bool {
        if self.writing[frame.slot] != Some(frame) {
            return false;
        }
        if frame.generation != self.generation {
            self.abandon(frame);
            return false;
        }
        self.writing[frame.slot] = None;
        if frame.position_us != self.position_us(now) {
            self.stats.late += 1;
            return false;
        }
        if self.ready.replace(frame).is_some() {
            self.stats.replaced += 1;
        }
        self.published_us = Some(frame.position_us);
        self.stats.published += 1;
        true
    }

    pub fn take(&mut self, now: i64) -> Option<Frame> {
        if self.borrowed.is_some() || self.ready?.position_us != self.position_us(now) {
            return None;
        }
        if let Some(start) = self.recovering_since.take() {
            self.stats.recovery_us = Some(now.saturating_sub(start));
        }
        self.borrowed = self.ready.take();
        self.borrowed
    }

    /// Check again after an asynchronous handoff. A seek or edit can
    /// invalidate the picture without ending the viewer's read.
    pub fn can_present(&self, frame: Frame, now: i64) -> bool {
        self.borrowed == Some(frame)
            && frame.generation == self.generation
            && frame.position_us == self.position_us(now)
    }

    /// A viewer may still be reading after detach or snapshot replacement.
    pub fn release(&mut self, frame: Frame) -> bool {
        if self.borrowed != Some(frame) {
            return false;
        }
        self.borrowed = None;
        true
    }
}
