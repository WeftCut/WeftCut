//! One coalescing producer notification. Only the producer clears pending.
use super::*;
use std::{sync::Condvar, task::Wake, time::Duration};
#[cfg(windows)]
#[allow(unsafe_code)]
mod windows;

pub(crate) struct Bell {
    #[cfg(test)]
    pub iterations: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    pub parked: std::sync::OnceLock<std::sync::mpsc::Sender<usize>>,
    #[cfg(test)]
    pub owner_life: std::sync::OnceLock<std::sync::mpsc::Sender<(std::thread::ThreadId, bool)>>,
    #[cfg(test)]
    pub still_decoded: std::sync::OnceLock<std::sync::mpsc::Sender<std::sync::mpsc::Sender<()>>>,
    #[cfg(test)]
    pub owner_wait: std::sync::OnceLock<std::sync::mpsc::Sender<()>>,
    #[cfg(test)]
    pub waiting: std::sync::OnceLock<std::sync::mpsc::Sender<u64>>,
    pending: Mutex<bool>,
    changed: Condvar,
    #[cfg(windows)]
    platform: windows::Event,
}
impl Wake for Bell {
    fn wake(self: Arc<Self>) {
        self.signal()
    }
    fn wake_by_ref(self: &Arc<Self>) {
        self.signal()
    }
}
impl Bell {
    pub fn new() -> Result<Self, ConfigError> {
        Ok(Self {
            #[cfg(test)]
            iterations: Default::default(),
            #[cfg(test)]
            parked: Default::default(),
            #[cfg(test)]
            owner_life: Default::default(),
            #[cfg(test)]
            still_decoded: Default::default(),
            #[cfg(test)]
            owner_wait: Default::default(),
            #[cfg(test)]
            waiting: Default::default(),
            pending: Mutex::new(false),
            changed: Condvar::new(),
            #[cfg(windows)]
            platform: windows::Event::new().map_err(|_| ConfigError::Wait)?,
        })
    }
    pub fn signal(&self) {
        *lock(&self.pending) = true;
        self.changed.notify_all();
        #[cfg(windows)]
        self.platform.signal();
    }
    pub fn begin(&self) {
        *lock(&self.pending) = false
    }
    #[cfg(test)]
    pub fn pending(&self) -> bool {
        *lock(&self.pending)
    }

    pub fn prepare(&self, clock: &Clock, until: Option<u64>) -> Option<MutexGuard<'_, bool>> {
        let guard = lock(&self.pending);
        if *guard || until.is_some_and(|t| clock.now_us() >= t) {
            return None;
        }
        Some(guard)
    }
    pub fn wait(&self, clock: &Clock, until: Option<u64>) -> Result<(), InternalFailure> {
        // A Windows event can still hold a signal drained before this wait.
        // Both platforms recheck the common predicate after an OS wake.
        #[cfg(test)]
        let mut witnessed = false;
        while let Some(guard) = self.prepare(clock, until) {
            #[cfg(test)]
            if !witnessed && until.is_none() {
                if let Some(tx) = self.parked.get() {
                    let _ = tx.send(self.iterations.load(std::sync::atomic::Ordering::Acquire));
                }
                witnessed = true;
            }
            #[cfg(windows)]
            {
                drop(guard);
                self.platform
                    .wait(until.map(|t| t.saturating_sub(clock.now_us())))
                    .map_err(|_| InternalFailure::Wait)?;
            }
            #[cfg(not(windows))]
            match until {
                Some(t) => drop(self.changed.wait_timeout(
                    guard,
                    Duration::from_micros(t.saturating_sub(clock.now_us())),
                )),
                None => drop(self.changed.wait(guard)),
            }
        }
        Ok(())
    }

    pub fn wait_cancel(&self, cancel: &Cancel, deadline: u64) -> WaitResult {
        // Lock order here is pending then playback slot. Observation and retirement
        // writers release the slot before notifying. No graph or job lock is needed.
        loop {
            let guard = lock(&self.pending);
            if cancel.is_cancelled() {
                return WaitResult::Cancelled;
            }
            let now = cancel.clock().now_us();
            if now >= deadline {
                return WaitResult::Deadline;
            }
            let end = cancel
                .request
                .as_ref()
                .and_then(playback::Request::expiry_us)
                .map_or(deadline, |t| deadline.min(t));
            #[cfg(test)]
            if let Some(tx) = self.waiting.get() {
                let _ = tx.send(end);
            }
            drop(
                self.changed
                    .wait_timeout(guard, Duration::from_micros(end.saturating_sub(now))),
            );
        }
    }
}
