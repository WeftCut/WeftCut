//! Auto-reset event for notifications and a producer-only relative deadline.
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows::{
    core::Result,
    Win32::{
        Foundation::{HANDLE, WAIT_FAILED},
        System::Threading::*,
    },
};

pub(super) struct Event {
    event: OwnedHandle,
    timer: OwnedHandle,
    #[cfg(test)]
    entering: std::sync::OnceLock<std::sync::mpsc::Sender<()>>,
}
fn raw(h: &OwnedHandle) -> HANDLE {
    HANDLE(h.as_raw_handle())
}
impl Event {
    pub fn new() -> Result<Self> {
        // SAFETY: Both unnamed handles transfer directly to unique RAII owners.
        unsafe {
            let event = OwnedHandle::from_raw_handle(CreateEventW(None, false, false, None)?.0);
            let timer = OwnedHandle::from_raw_handle(
                CreateWaitableTimerExW(
                    None,
                    None,
                    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    TIMER_ALL_ACCESS.0,
                )?
                .0,
            );
            Ok(Self {
                event,
                timer,
                #[cfg(test)]
                entering: Default::default(),
            })
        }
    }
    pub fn signal(&self) {
        // SAFETY: The shared borrow keeps the private event open through SetEvent.
        unsafe {
            let _ = SetEvent(raw(&self.event));
        }
    }
    pub fn wait(&self, delay: Option<u64>) -> Result<()> {
        // SAFETY: Both handles and the due-time value outlive these synchronous calls.
        // The event stays signalled across the predicate-to-wait gap.
        let status = unsafe {
            if let Some(us) = delay {
                if us == 0 {
                    return Ok(());
                }
                // Negative 100 ns ticks are relative. Recheck longer deadlines on wake.
                let ticks = -i64::try_from(us.saturating_mul(10)).unwrap_or(i64::MAX);
                SetWaitableTimer(raw(&self.timer), &ticks, 0, None, None, false)?;
                #[cfg(test)]
                if let Some(tx) = self.entering.get() {
                    let _ = tx.send(());
                }
                WaitForMultipleObjects(&[raw(&self.event), raw(&self.timer)], false, INFINITE)
            } else {
                #[cfg(test)]
                if let Some(tx) = self.entering.get() {
                    let _ = tx.send(());
                }
                WaitForSingleObject(raw(&self.event), INFINITE)
            }
        };
        if status == WAIT_FAILED {
            return Err(windows::core::Error::from_thread());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::{
            mpsc::{self, Receiver},
            Arc,
        },
        thread,
        time::{Duration, Instant},
    };

    const LIMIT: Duration = Duration::from_secs(10);
    const LONG: u64 = 60_000_000;
    const SHORT: u64 = 20_000;

    fn start(
        event: Arc<Event>,
        delay: Option<u64>,
    ) -> (Receiver<Duration>, thread::JoinHandle<()>) {
        let (send, done) = mpsc::channel();
        let (enter, entered) = mpsc::channel();
        event.entering.set(enter).unwrap();
        let thread = thread::spawn(move || {
            let before = Instant::now();
            event.wait(delay).unwrap();
            send.send(before.elapsed()).unwrap();
        });
        assert!(entered.recv_timeout(LIMIT).is_ok());
        (done, thread)
    }

    #[test]
    fn event_retains_a_signal_before_wait() {
        let e = Arc::new(Event::new().unwrap());
        e.signal();
        let (done, t) = start(e, None);
        assert!(done.recv_timeout(LIMIT).is_ok());
        t.join().unwrap();
    }

    #[test]
    fn timer_alone_never_returns_before_deadline() {
        let e = Arc::new(Event::new().unwrap());
        let (done, t) = start(e, Some(SHORT));
        let elapsed = done.recv_timeout(LIMIT).unwrap();
        t.join().unwrap();
        assert!(elapsed >= Duration::from_micros(SHORT));
    }

    #[test]
    fn signal_interrupts_a_long_timer() {
        let e = Arc::new(Event::new().unwrap());
        let (done, t) = start(e.clone(), Some(LONG));
        assert_eq!(
            done.recv_timeout(Duration::from_micros(SHORT)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        e.signal();
        assert!(done.recv_timeout(LIMIT).is_ok());
        t.join().unwrap();
    }

    fn armed() -> Arc<Event> {
        let e = Arc::new(Event::new().unwrap());
        e.signal();
        e.wait(Some(SHORT)).unwrap();
        e
    }

    #[test]
    fn later_deadline_replaces_the_earlier_timer() {
        let e = armed();
        let later = SHORT * 3;
        let (done, t) = start(e, Some(later));
        let elapsed = done.recv_timeout(LIMIT).unwrap();
        t.join().unwrap();
        assert!(elapsed >= Duration::from_micros(later));
    }

    #[test]
    fn indefinite_wait_ignores_previously_armed_timer() {
        let e = armed();
        let (done, t) = start(e.clone(), None);
        assert_eq!(
            done.recv_timeout(Duration::from_micros(SHORT * 3)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        e.signal();
        assert!(done.recv_timeout(LIMIT).is_ok());
        t.join().unwrap();
    }
}
