//! An interruptible wait without changing the system timer period.
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::Arc;
use windows::Win32::{Foundation::HANDLE, System::Threading::*};

pub struct Timer {
    pub signal: Arc<OwnedHandle>,
    timer: OwnedHandle,
}

pub fn notify(signal: &OwnedHandle) {
    // SAFETY: The input thread retains its own reference until it exits.
    unsafe { SetEvent(HANDLE(signal.as_raw_handle())).expect("signal input") }
}

impl Timer {
    pub fn new() -> windows::core::Result<Self> {
        // SAFETY: Each new kernel handle is transferred once to OwnedHandle.
        unsafe {
            let event = CreateEventW(None, false, false, None)?;
            let signal = Arc::new(OwnedHandle::from_raw_handle(event.0));
            let timer = CreateWaitableTimerExW(
                None,
                None,
                CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                TIMER_ALL_ACCESS.0,
            )?;
            Ok(Self {
                signal,
                timer: OwnedHandle::from_raw_handle(timer.0),
            })
        }
    }

    pub fn wait(&self, us: i64) -> std::io::Result<()> {
        if us <= 0 {
            return Ok(());
        }
        let event = HANDLE(self.signal.as_raw_handle());
        let timer = HANDLE(self.timer.as_raw_handle());
        let due = -10 * us;
        // SAFETY: Both handles outlive the wait. Input has priority on a tie.
        unsafe {
            SetWaitableTimer(timer, &due, 0, None, None, false).map_err(std::io::Error::other)?;
            match WaitForMultipleObjects(&[event, timer], false, INFINITE).0 {
                0 | 1 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            }
        }
    }
}
