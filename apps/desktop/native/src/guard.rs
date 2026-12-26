//! Ends the app's child processes whatever ends the app (ADR 0155).
//!
//! An owner inside the app stops each child it lets go of, but its last step
//! dies with the app: the kill from the ffmpeg owner's background thread
//! (`crate::ffmpeg`), or Chromium's own shutdown for the Motif reader
//! utility. An app that exits (or is killed) with a child in flight leaves the
//! child running. One wedged in a hardware session ignores the SIGTERM it
//! got, and a utility whose JS thread is stuck never notices its parent is
//! gone.
//!
//! So every child is also handed, once it runs, to something that outlives
//! the app and acts on its death:
//!
//! - macOS / Linux: the reaper process (`weftcut-reaper`, beside this addon;
//!   see `reaper/src/lib.rs`). The kernel closes its input when the app exits,
//!   however it exits, and it then runs the same stop for every child not yet
//!   taken back.
//! - Windows: a job object that kills its processes when its last handle
//!   closes, which is the app's exit. Windows has no SIGTERM, so this is the
//!   kill the owner would have used. A child that an existing job cannot take
//!   gets another.
//!
//! ffmpeg / ffprobe children are adopted at spawn ([`adopt`]) and taken back
//! when their owner lets go of the reaped process ([`Adopted`]'s drop). A
//! process main forks itself is handed over by pid ([`guard_process`]) and
//! taken back when main sees it exit ([`release_process`]).

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use napi_derive::napi;

#[cfg(all(test, unix))]
pub(crate) use unix::held;
#[cfg(unix)]
pub(crate) use unix::{adopt, Adopted};
#[cfg(windows)]
pub(crate) use windows_job::{adopt, Adopted};

/// Hand a process main forked (the Motif reader utility) to the guard, so it
/// ends with the app however the app ends. `pid` must be main's running
/// child, from its `spawn` until its `exit` is reported: only then is the
/// number still that process. False if it could not be held.
#[napi]
#[cfg_attr(test, allow(dead_code))] // napi registration is absent in a Rust unit-test executable.
pub fn guard_process(pid: u32) -> bool {
    let mut held = forked();
    if held.contains_key(&pid) {
        return true;
    }
    let Some(adopted) = adopt_pid(pid) else {
        return false;
    };
    held.insert(pid, adopted);
    true
}

/// Take back a process [`guard_process`] holds, once main has seen it exit.
#[napi]
#[cfg_attr(test, allow(dead_code))] // napi registration is absent in a Rust unit-test executable.
pub fn release_process(pid: u32) {
    forked().remove(&pid);
}

/// The processes main handed over by pid.
fn forked() -> MutexGuard<'static, HashMap<u32, Adopted>> {
    static FORKED: LazyLock<Mutex<HashMap<u32, Adopted>>> = LazyLock::new(Default::default);
    FORKED.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(unix)]
fn adopt_pid(pid: u32) -> Option<Adopted> {
    adopt(pid)
}

/// The job needs a handle with quota and terminate rights; once the process
/// is in, the job holds it and the handle is closed.
#[cfg(windows)]
fn adopt_pid(pid: u32) -> Option<Adopted> {
    use tracing::warn;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};
    // SAFETY: the handle is closed once the process is in the job.
    unsafe {
        let process = match OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid) {
            Ok(process) => process,
            Err(error) => {
                warn!("could not open process {pid} for the app's job: {error}; it will outlive an app that dies");
                return None;
            }
        };
        let adopted = adopt(process.0 as usize);
        let _ = CloseHandle(process);
        adopted
    }
}

#[cfg(unix)]
mod unix {
    use std::collections::HashMap;
    use std::ffi::{CStr, OsStr};
    use std::io::Write;
    use std::os::unix::ffi::OsStrExt;
    use std::path::PathBuf;
    use std::process::{Child, ChildStdin};
    use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

    use tracing::warn;
    use weftcut_reaper::{adopt_line, command, release_line, start_time, BINARY};

    /// A child the reaper holds. Dropping it takes the child back; drop it
    /// only once the child is reaped (or its owner is gone with it).
    pub(crate) struct Adopted {
        pid: u32,
    }

    impl Drop for Adopted {
        fn drop(&mut self) {
            let mut reaper = lock();
            reaper.children.remove(&self.pid);
            reaper.send(&release_line(self.pid));
        }
    }

    /// Hand a running, unreaped child to the reaper. `None` if it has already
    /// exited.
    pub(crate) fn adopt(pid: u32) -> Option<Adopted> {
        let start = start_time(pid)?;
        let mut reaper = lock();
        reaper.children.insert(pid, start);
        reaper.send(&adopt_line(pid, start));
        Some(Adopted { pid })
    }

    static REAPER: LazyLock<Mutex<Reaper>> = LazyLock::new(|| {
        Mutex::new(Reaper {
            process: None,
            binary: None,
            children: HashMap::new(),
        })
    });

    fn lock() -> MutexGuard<'static, Reaper> {
        REAPER.lock().unwrap_or_else(PoisonError::into_inner)
    }

    struct Reaper {
        /// The running reaper and its input, started with the first child.
        process: Option<(Child, ChildStdin)>,
        /// Resolved once: `Some(None)` when there is no reaper to start.
        binary: Option<Option<PathBuf>>,
        /// What the reaper holds: each child's pid and start time. Kept here
        /// too, so a reaper that died can be replaced with all of it.
        children: HashMap<u32, u64>,
    }

    impl Reaper {
        /// Tell the reaper; `children` already reflects `line`. A reaper that
        /// is gone (it never runs out of input on its own) is replaced.
        fn send(&mut self, line: &str) {
            if let Some((_, input)) = &mut self.process {
                if input.write_all(line.as_bytes()).is_ok() {
                    return;
                }
                warn!("the child reaper exited; starting another");
                if let Some((mut process, _)) = self.process.take() {
                    let _ = process.kill();
                    let _ = process.wait();
                }
            }
            self.start();
        }

        /// Start a reaper holding every current child.
        fn start(&mut self) {
            let Some(binary) = self.binary.get_or_insert_with(locate).clone() else {
                return;
            };
            let spawned = command(&binary).spawn();
            let mut process = match spawned {
                Ok(process) => process,
                Err(error) => {
                    warn!(
                        "could not start the child reaper {}: {error}; child processes will outlive an app that dies",
                        binary.display()
                    );
                    self.binary = Some(None);
                    return;
                }
            };
            let mut input = process.stdin.take().expect("stdin is piped");
            let held: String = self
                .children
                .iter()
                .map(|(&pid, &start)| adopt_line(pid, start))
                .collect();
            if input.write_all(held.as_bytes()).is_ok() {
                self.process = Some((process, input));
            } else {
                warn!("the child reaper exited at start");
                let _ = process.kill();
                let _ = process.wait();
            }
        }
    }

    /// The reaper beside this addon (the `.node`, or a test binary).
    fn locate() -> Option<PathBuf> {
        let path = this_image()?.parent()?.join(BINARY);
        if path.is_file() {
            return Some(path);
        }
        warn!(
            "no child reaper at {}; child processes will outlive an app that dies",
            path.display()
        );
        None
    }

    /// The file this code was loaded from.
    fn this_image() -> Option<PathBuf> {
        let mut info: libc::Dl_info = unsafe { std::mem::zeroed() };
        let here = this_image as fn() -> Option<PathBuf> as *const libc::c_void;
        // SAFETY: dladdr fills `info` for an address inside a loaded image;
        // `here` is one of ours.
        if unsafe { libc::dladdr(here, &mut info) } == 0 || info.dli_fname.is_null() {
            return None;
        }
        // SAFETY: a non-null dli_fname is a NUL-terminated path owned by the
        // loader for the life of the image.
        let name = unsafe { CStr::from_ptr(info.dli_fname) };
        Some(PathBuf::from(OsStr::from_bytes(name.to_bytes())))
    }

    #[cfg(test)]
    pub(crate) fn held(pid: u32) -> Option<u64> {
        lock().children.get(&pid).copied()
    }
}

#[cfg(windows)]
mod windows_job {
    use std::sync::{Mutex, MutexGuard, PoisonError};

    use tracing::warn;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// A child in one of the app's jobs. Nothing to undo: an exited process
    /// leaves its job by itself.
    pub(crate) struct Adopted;

    /// Put a running child in a kill-on-close job of the app. `process` is its
    /// process handle, with quota and terminate rights.
    ///
    /// Usually there is one job. Windows refuses a child that is already in a
    /// job (its launcher's, a debugger's) unless every process of the job it
    /// is offered is in that one too, so a job that holds a child from outside
    /// cannot take a later one from inside. Such a child gets a job of its
    /// own, which later children laid out like it share.
    pub(crate) fn adopt(process: usize) -> Option<Adopted> {
        let process = HANDLE(process as *mut std::ffi::c_void);
        let mut jobs = jobs();
        // SAFETY: the handles are open: a job for the app's life, the process
        // because its caller holds it while the process runs.
        if jobs
            .iter()
            .any(|&job| unsafe { AssignProcessToJobObject(handle(job), process) }.is_ok())
        {
            return Some(Adopted);
        }
        let job = create()?;
        // SAFETY: as above; a job that took nothing is closed, empty.
        match unsafe { AssignProcessToJobObject(job, process) } {
            Ok(()) => {
                jobs.push(job.0 as usize);
                Some(Adopted)
            }
            Err(error) => {
                warn!("could not put a child process in the app's job: {error}; it will outlive an app that dies");
                let _ = unsafe { CloseHandle(job) };
                None
            }
        }
    }

    /// The jobs that hold a child, never closed: the app's exit closes them,
    /// and that is what kills what is left in each.
    fn jobs() -> MutexGuard<'static, Vec<usize>> {
        static JOBS: Mutex<Vec<usize>> = Mutex::new(Vec::new());
        JOBS.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn handle(job: usize) -> HANDLE {
        HANDLE(job as *mut std::ffi::c_void)
    }

    /// An empty job that kills its processes when its last handle closes. Not
    /// inheritable, so no child keeps it open.
    fn create() -> Option<HANDLE> {
        // SAFETY: plain Win32 calls; the limits struct outlives the call that
        // reads it.
        unsafe {
            let job = match CreateJobObjectW(None, PCWSTR::null()) {
                Ok(job) => job,
                Err(error) => {
                    warn!("could not create the app's job: {error}; child processes will outlive an app that dies");
                    return None;
                }
            };
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if let Err(error) = set {
                warn!("could not make the app's job kill on close: {error}; child processes will outlive an app that dies");
                let _ = CloseHandle(job);
                return None;
            }
            Some(job)
        }
    }

    /// Whether one of the app's jobs holds `process`, and kills on close.
    #[cfg(test)]
    pub(super) fn holds(process: HANDLE) -> bool {
        use windows::Win32::System::JobObjects::{IsProcessInJob, QueryInformationJobObject};
        jobs().iter().any(|&job| {
            let mut member = windows::core::BOOL::default();
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            // SAFETY: both handles are open; the limits struct is written
            // within its size.
            unsafe {
                IsProcessInJob(process, Some(handle(job)), &mut member)
                    .expect("query job membership");
                QueryInformationJobObject(
                    Some(handle(job)),
                    JobObjectExtendedLimitInformation,
                    (&mut limits as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                    None,
                )
                .expect("query job limits");
            }
            member.as_bool()
                && limits.BasicLimitInformation.LimitFlags.0 & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.0
                    != 0
        })
    }
}

#[cfg(test)]
mod tests {
    use std::process::{Child, Command, Stdio};

    use super::*;

    /// A long-running process that is not ffmpeg and not spawned through the
    /// ffmpeg owner: what main hands over by pid.
    fn sleeper() -> Child {
        #[cfg(unix)]
        let mut command = Command::new("sleep");
        #[cfg(unix)]
        command.arg("30");
        #[cfg(windows)]
        let mut command = Command::new("ping");
        #[cfg(windows)]
        command.args(["-n", "30", "127.0.0.1"]);
        command
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a sleeper")
    }

    #[cfg(unix)]
    #[test]
    fn the_reaper_holds_a_process_handed_over_by_pid_until_it_is_released() {
        let mut child = sleeper();
        let pid = child.id();
        assert!(guard_process(pid));
        let start = weftcut_reaper::start_time(pid).expect("a running child has a start time");
        assert_eq!(held(pid), Some(start));
        // A second hand-over (a repeated `spawn`) keeps the one hold: one
        // release must take it back.
        assert!(guard_process(pid));
        release_process(pid);
        assert_eq!(held(pid), None);
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[cfg(windows)]
    fn handle_of(child: &Child) -> windows::Win32::Foundation::HANDLE {
        use std::os::windows::io::AsRawHandle;
        windows::Win32::Foundation::HANDLE(child.as_raw_handle())
    }

    #[cfg(windows)]
    #[test]
    fn a_job_holds_a_process_handed_over_by_pid() {
        let mut child = sleeper();
        assert!(guard_process(child.id()));
        assert!(windows_job::holds(handle_of(&child)));
        release_process(child.id());
        child.kill().unwrap();
        child.wait().unwrap();
    }

    /// The app can be put in a job after it started a child (a launcher that
    /// assigns once the app runs), and a child can be started in a job the app
    /// is not in. Either way the guard then meets a child from inside a job
    /// while it holds one from outside, which one job cannot take.
    #[cfg(windows)]
    #[test]
    fn a_child_inside_another_job_is_held_while_one_outside_is() {
        use windows::core::PCWSTR;
        use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};
        let mut outside = sleeper();
        assert!(guard_process(outside.id()));
        let mut inside = sleeper();
        // SAFETY: plain Win32 calls on handles open for the test's life. The
        // launcher's job is leaked: closing it changes nothing for a test.
        unsafe {
            let launcher = CreateJobObjectW(None, PCWSTR::null()).expect("create a job");
            AssignProcessToJobObject(launcher, handle_of(&inside)).expect("put the child in it");
        }
        assert!(guard_process(inside.id()));
        assert!(windows_job::holds(handle_of(&inside)));
        assert!(windows_job::holds(handle_of(&outside)));
        // A second child laid out like the first shares its job.
        let mut again = sleeper();
        assert!(guard_process(again.id()));
        assert!(windows_job::holds(handle_of(&again)));
        for child in [&mut outside, &mut inside, &mut again] {
            release_process(child.id());
            child.kill().unwrap();
            child.wait().unwrap();
        }
    }

    #[test]
    fn a_pid_with_no_process_is_not_held() {
        let pid = {
            let mut child = sleeper();
            child.kill().unwrap();
            child.wait().unwrap();
            child.id()
        };
        // Reaped, and on Windows its handle closed with `child`: the number
        // names no process (a reuse this soon is not expected), so there is
        // nothing to hold.
        assert!(!guard_process(pid));
        release_process(pid);
    }
}
