//! One headless preview session, driven by observations of the audio clock.
//! Call `poll` on the producer after each control event, completion or deadline.
//! All host times are nonnegative microseconds on one monotonic clock.

mod clock;

pub use clock::{Observation, Update};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use weftcut_eval::{frame_index_round, frame_round_start_us, time_us_at_frame, US_PER_SEC};

/// One slot per Viewer output and one more for a write. Obsolete writes keep
/// their slots until the decoder or GPU signals completion.
pub const SLOT_COUNT: usize = 4;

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
    /// The position the session expects to ask for after this one while it
    /// plays, so a renderer can start that picture's decodes early. A hint:
    /// the following request may name any position.
    pub next_position_us: Option<i64>,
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
    /// Published pictures whose windows ended before the viewer could take them.
    pub replaced: u64,
    pub cancelled: u64,
    /// Frame windows skipped between dispatches while continuously attached.
    pub skipped: u64,
    /// Completed after the clock passed the end of the frame's window.
    pub late: u64,
    /// From the latest attach or clock discontinuity to the first picture
    /// taken after it; `None` until that picture is taken.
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
    borrowed: Vec<Frame>,
    lease_count: usize,
    published_us: Option<i64>,
    last_dispatch: Option<i64>,
    lead_us: i64,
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
            borrowed: Vec::new(),
            lease_count: 1,
            published_us: None,
            last_dispatch: None,
            lead_us: 0,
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
        let update = self.clock.observe(a, now);
        if update == Update::Discontinuity {
            self.invalidate();
            if self.attached {
                self.recovering_since = Some(now);
                self.stats.recovery_us = None;
            }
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

    pub fn set_lead_us(&mut self, lead_us: i64) {
        self.lead_us = lead_us;
    }

    /// How many pictures may be out at once. Capped so a write can start
    /// with every lease out.
    pub fn set_lease_count(&mut self, lease_count: usize) {
        self.lease_count = lease_count.min(SLOT_COUNT - 1);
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
            next_position_us: None,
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
        if self.ready.is_some() {
            return Step::Idle;
        }
        let clock_index = self.grid.index(self.predicted_us(now));
        if !self.clock.playing() && self.published_us == Some(self.grid.time(clock_index)) {
            return Step::Idle;
        }
        let index = if self.clock.playing() {
            self.last_dispatch
                .map_or(clock_index, |last| (last + 1).max(clock_index))
        } else {
            clock_index
        };
        if index > self.grid.last {
            return Step::Idle;
        }
        let position_us = self.grid.time(index);
        let window_start = frame_round_start_us(index, self.grid.num, self.grid.den);
        let horizon = self.predicted_us(now).saturating_add(self.lead_us);
        if window_start > horizon {
            return self
                .clock
                .deadline(window_start.saturating_sub(self.lead_us))
                .map_or(Step::Idle, Step::WakeAt);
        }
        let Some(slot) = (0..SLOT_COUNT).find(|&i| {
            self.writing[i].is_none()
                && self.borrowed.iter().all(|f| f.slot != i)
                && self.ready.is_none_or(|f| f.slot != i)
        }) else {
            return Step::Idle;
        };

        if let Some(prev) = self.last_dispatch.replace(index) {
            self.stats.skipped += (index - prev - 1).max(0) as u64;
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
                next_position_us: (self.clock.playing() && index < self.grid.last)
                    .then(|| self.grid.time(index + 1)),
            },
        }
    }

    /// Check before expensive decode steps and before submitting a GPU write.
    pub fn is_current(&self, frame: Frame, now: i64) -> bool {
        self.writing[frame.slot] == Some(frame)
            && frame.generation == self.generation
            && self.window_open(frame, now)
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
        if !self.window_open(frame, now) {
            self.stats.late += 1;
            return false;
        }
        self.ready = Some(frame);
        self.published_us = Some(frame.position_us);
        self.stats.published += 1;
        true
    }

    pub fn take(&mut self, now: i64) -> Option<Frame> {
        let frame = self.ready?;
        if !self.window_open(frame, now) {
            self.ready = None;
            self.stats.replaced += 1;
            return None;
        }
        if self.borrowed.len() >= self.lease_count {
            return None;
        }
        if let Some(start) = self.recovering_since.take() {
            self.stats.recovery_us = Some(now.saturating_sub(start));
        }
        let frame = self.ready.take()?;
        self.borrowed.push(frame);
        Some(frame)
    }

    /// Check again after an asynchronous handoff. A seek or edit can
    /// invalidate the picture without ending the viewer's read.
    pub fn can_present(&self, frame: Frame, now: i64) -> bool {
        self.borrowed.contains(&frame)
            && frame.generation == self.generation
            && self.window_open(frame, now)
    }

    fn window_open(&self, frame: Frame, now: i64) -> bool {
        let index = self.grid.index(frame.position_us);
        self.grid.index(self.predicted_us(now)) <= index
    }

    /// A viewer may still be reading after detach or snapshot replacement.
    pub fn release(&mut self, frame: Frame) -> bool {
        let Some(index) = self.borrowed.iter().position(|borrowed| *borrowed == frame) else {
            return false;
        };
        self.borrowed.swap_remove(index);
        true
    }
}
