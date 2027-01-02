//! Memory telemetry: which processes are the app's, and how much RAM the host
//! has left. Host telemetry is optional: an OS query failure is not zero RAM.

use std::collections::{HashMap, HashSet};
use sysinfo::Pid;

/// `root` and its descendants, from each process's recorded parent.
///
/// A child is adopted only if it started no earlier than its parent. Windows
/// keeps a dead parent's PID in its children, and the PID is soon reused: the
/// process given it would otherwise adopt every orphan left by the dead one
/// (a whole desktop session, when the dead parent launched `explorer.exe`).
/// Linux and macOS reparent orphans, so there the check always holds. A process
/// whose start time cannot be read is not adopted.
pub(super) fn process_tree(
    root: Pid,
    links: impl IntoIterator<Item = (Pid, Option<Pid>)>,
    started: impl Fn(Pid) -> Option<u64>,
) -> HashSet<Pid> {
    let mut children: HashMap<Pid, Vec<Pid>> = HashMap::new();
    for (pid, parent) in links {
        if let Some(parent) = parent.filter(|parent| *parent != pid) {
            children.entry(parent).or_default().push(pid);
        }
    }
    let mut owned = HashSet::from([root]);
    let Some(root_started) = started(root) else {
        return owned;
    };
    let mut frontier = vec![(root, root_started)];
    while let Some((parent, parent_started)) = frontier.pop() {
        for &child in children.get(&parent).into_iter().flatten() {
            if owned.contains(&child) {
                continue;
            }
            if let Some(child_started) = started(child).filter(|s| *s >= parent_started) {
                owned.insert(child);
                frontier.push((child, child_started));
            }
        }
    }
    owned
}

/// When `pid` started, comparable only with another value from this function.
#[cfg(not(windows))]
pub(super) fn process_started(system: &sysinfo::System, pid: Pid) -> Option<u64> {
    system.process(pid).map(sysinfo::Process::start_time)
}

/// When `pid` started, comparable only with another value from this function.
///
/// The creation FILETIME (100 ns ticks), not sysinfo's whole seconds: a PID
/// reused within the second its owner exited would still pass a seconds check.
/// It is wall-clock time, so a backward clock step between a parent's and a
/// child's creation drops that child from the tree.
#[cfg(windows)]
pub(super) fn process_started(_system: &sysinfo::System, pid: Pid) -> Option<u64> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: the handle is closed once queried, and each out-pointer is a
    // live FILETIME.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid.as_u32()).ok()?;
        let times = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        times.ok()?;
    }
    Some((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

/// `pid`'s private memory in bytes: memory no other process can share. Pages
/// backed by a file (loaded libraries, a model's mapped weights) are left out:
/// they are reclaimable, and resident size charges them again to every
/// process that maps them. Shared anonymous memory is left out on Windows and
/// Linux and charged in full to each process on macOS.
///
/// Windows counts the private working set: only what is in RAM. Its private
/// commit (`PrivateUsage`) also holds the backing WDDM reserves for each GPU
/// allocation, so a model run whose weights sit in VRAM would read its whole
/// VRAM size. A build that does not fill the field (before the September 2023
/// update of Windows 10 22H2 and Windows 11 22H2) has no private figure.
#[cfg(windows)]
pub(super) fn private_bytes(pid: Pid) -> Option<u64> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let mut counters = PROCESS_MEMORY_COUNTERS_EX2 {
        cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32,
        ..Default::default()
    };
    // SAFETY: the handle is closed once queried, and `cb` is the size of the
    // live counters struct the out-pointer names.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid.as_u32()).ok()?;
        let read = GetProcessMemoryInfo(
            process,
            (&raw mut counters).cast::<PROCESS_MEMORY_COUNTERS>(),
            counters.cb,
        );
        let _ = CloseHandle(process);
        read.ok()?;
    }
    private_working_set(&counters)
}

/// A process with a working set always has private pages in it, so a zero
/// private working set beside a nonzero working set is a build that left the
/// EX2 field unfilled.
#[cfg(windows)]
fn private_working_set(
    counters: &windows::Win32::System::ProcessStatus::PROCESS_MEMORY_COUNTERS_EX2,
) -> Option<u64> {
    (counters.PrivateWorkingSetSize > 0 || counters.WorkingSetSize == 0)
        .then_some(counters.PrivateWorkingSetSize as u64)
}

/// See the Windows twin.
#[cfg(target_os = "macos")]
pub(super) fn private_bytes(pid: Pid) -> Option<u64> {
    let pid = libc::pid_t::try_from(pid.as_u32()).ok()?;
    // SAFETY: the buffer is a live, zeroed `rusage_info_v2`, the flavor's struct.
    unsafe {
        let mut info: libc::rusage_info_v2 = std::mem::zeroed();
        let read = libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, (&raw mut info).cast());
        (read == 0).then_some(info.ri_phys_footprint)
    }
}

/// See the Windows twin.
#[cfg(target_os = "linux")]
pub(super) fn private_bytes(pid: Pid) -> Option<u64> {
    status_private_bytes(&std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?)
}

/// Resident anonymous pages plus swapped ones, from `/proc/<pid>/status`.
/// RssAnon leaves out file pages and shmem; swap would otherwise make a
/// process read smaller exactly when memory is tight.
#[cfg(any(target_os = "linux", test))]
fn status_private_bytes(status: &str) -> Option<u64> {
    let kib = |name: &str| {
        status.lines().find_map(|line| {
            line.strip_prefix(name)?
                .trim()
                .strip_suffix("kB")?
                .trim()
                .parse::<u64>()
                .ok()
        })
    };
    let anon = kib("RssAnon:")?;
    Some((anon + kib("VmSwap:").unwrap_or(0)) * 1024)
}

pub(super) fn available_memory(system: &sysinfo::System) -> Option<f64> {
    #[cfg(target_os = "macos")]
    let available = macos_available_bytes(system.total_memory());
    #[cfg(not(target_os = "macos"))]
    let available = valid_available_bytes(system.total_memory(), system.available_memory());
    available.map(|bytes| bytes as f64 / 1048576.0)
}

/// The operating system's own verdict on the host's memory, where it gives
/// one: the macOS kernel's pressure level, which counts compression and
/// swapping that no count of free pages shows. `None` on other systems and
/// when the level cannot be read.
pub(super) fn host_pressure() -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    {
        macos_pressure_level().and_then(pressure_name)
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// The name of a `kern.memorystatus_vm_pressure_level` value; the values are
/// the dispatch memory-pressure flags. Another value has no name.
#[cfg(any(target_os = "macos", test))]
fn pressure_name(level: i32) -> Option<&'static str> {
    match level {
        1 => Some("normal"),
        2 => Some("warning"),
        4 => Some("critical"),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn macos_pressure_level() -> Option<i32> {
    let mut level: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    // SAFETY: the name is NUL-terminated; `level` and `size` describe one int,
    // and nothing is written to the kernel.
    let result = unsafe {
        libc::sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            (&raw mut level).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (result == 0 && size == std::mem::size_of::<libc::c_int>()).then_some(level)
}

fn valid_available_bytes(total: u64, available: u64) -> Option<u64> {
    // sysinfo initializes totals to zero when Windows/Linux queries fail.
    // A valid zero availability must still trigger real host pressure.
    (total > 0 && available <= total).then_some(available)
}

#[cfg(any(target_os = "macos", test))]
fn reclaimable_bytes(
    total: u64,
    page_size: u64,
    free: u64,
    inactive: u64,
    purgeable: u64,
) -> Option<u64> {
    if page_size == 0 {
        return None;
    }
    let available = free
        .checked_add(inactive)?
        .checked_add(purgeable)?
        .checked_mul(page_size)?;
    valid_available_bytes(total, available)
}

#[cfg(target_os = "macos")]
fn macos_available_bytes(total: u64) -> Option<u64> {
    // sysinfo 0.37 subtracts compressor pages from free + inactive + purgeable.
    // Those pages already occupy a separate VM queue: subtracting them again
    // can report zero usable RAM on an otherwise healthy compressed-memory Mac.
    // Speculative pages are already included in free_count (Apple's
    // osfmk/mach/vm_statistics.h); do not add them a second time either.
    unsafe extern "C" {
        fn mach_port_deallocate(
            task: libc::mach_port_t,
            name: libc::mach_port_t,
        ) -> libc::kern_return_t;
    }
    // SAFETY: the initialized statistics buffer and count match HOST_VM_INFO64.
    // mach_host_self creates a send right which is returned after every query.
    unsafe {
        let page_size = libc::sysconf(libc::_SC_PAGESIZE);
        if page_size <= 0 {
            return None;
        }
        #[allow(deprecated)]
        let host = libc::mach_host_self();
        let mut stats: libc::vm_statistics64 = std::mem::zeroed();
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let result = libc::host_statistics64(
            host,
            libc::HOST_VM_INFO64,
            (&mut stats as *mut libc::vm_statistics64).cast(),
            &mut count,
        );
        #[allow(deprecated)]
        mach_port_deallocate(libc::mach_task_self(), host);
        // Older supported macOS kernels return a shorter struct than current
        // libc headers. Only require the prefix containing the fields we use.
        let required_count = (std::mem::offset_of!(libc::vm_statistics64, purgeable_count)
            + std::mem::size_of::<libc::natural_t>())
            / std::mem::size_of::<libc::integer_t>();
        if result != libc::KERN_SUCCESS || (count as usize) < required_count {
            return None;
        }
        reclaimable_bytes(
            total,
            page_size as u64,
            stats.free_count.into(),
            stats.inactive_count.into(),
            stats.purgeable_count.into(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pressure_level_is_named_only_when_it_is_one_the_kernel_defines() {
        assert_eq!(pressure_name(1), Some("normal"));
        assert_eq!(pressure_name(2), Some("warning"));
        assert_eq!(pressure_name(4), Some("critical"));
        assert_eq!(pressure_name(0), None);
        assert_eq!(pressure_name(3), None);
    }

    /// The kernel answers the level to an unprivileged process.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_host_pressure_level_is_read_on_macos() {
        assert!(host_pressure().is_some());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn no_host_pressure_verdict_where_the_system_gives_none() {
        assert_eq!(host_pressure(), None);
    }

    /// `(pid, parent, started)` rows: the tree of root 100 over them.
    fn tree(rows: &[(u32, Option<u32>, Option<u64>)]) -> Vec<u32> {
        let pid = Pid::from_u32;
        let started: HashMap<Pid, u64> = rows
            .iter()
            .filter_map(|&(p, _, s)| Some((pid(p), s?)))
            .collect();
        let mut owned: Vec<u32> = process_tree(
            pid(100),
            rows.iter().map(|&(p, parent, _)| (pid(p), parent.map(pid))),
            |p| started.get(&p).copied(),
        )
        .into_iter()
        .map(Pid::as_u32)
        .collect();
        owned.sort_unstable();
        owned
    }

    #[test]
    fn real_children_and_grandchildren_are_the_tree() {
        let rows = [
            (100, Some(1), Some(50)),
            (101, Some(100), Some(60)),
            (102, Some(101), Some(70)),
            // Started in the same tick as its parent: still its child.
            (103, Some(100), Some(50)),
            (200, Some(1), Some(10)),
        ];
        assert_eq!(tree(&rows), [100, 101, 102, 103]);
    }

    #[test]
    fn orphans_of_a_dead_process_whose_pid_was_reused_are_not_adopted() {
        let rows = [
            (100, Some(1), Some(50)),
            // Left by the process that held PID 100 before the app did, with
            // a child of its own.
            (300, Some(100), Some(20)),
            (301, Some(300), Some(30)),
            // Our child 101 exited and its PID went to 102's dead parent.
            (101, Some(100), Some(60)),
            (102, Some(101), Some(55)),
            (103, Some(102), Some(70)),
        ];
        // 102 is younger than the app but older than the 101 it claims: the
        // check is against each parent, not the root.
        assert_eq!(tree(&rows), [100, 101]);
    }

    #[test]
    fn a_child_whose_start_cannot_be_read_is_not_adopted() {
        let rows = [
            (100, Some(1), Some(50)),
            (101, Some(100), None),
            (102, Some(101), Some(70)),
        ];
        assert_eq!(tree(&rows), [100]);
    }

    #[test]
    fn reused_pids_that_form_a_cycle_end_the_walk() {
        let rows = [
            (100, Some(102), Some(50)),
            (101, Some(100), Some(50)),
            (102, Some(101), Some(50)),
        ];
        assert_eq!(tree(&rows), [100, 101, 102]);
    }

    #[test]
    fn linux_private_memory_is_anonymous_resident_plus_swapped_pages() {
        let status = "Name:\tx\nVmRSS:\t  900 kB\nRssAnon:\t  300 kB\nRssFile:\t  600 kB\nRssShmem:\t 0 kB\nVmSwap:\t  50 kB\n";
        assert_eq!(status_private_bytes(status), Some(350 * 1024));
        // A kernel thread has no address space and no RssAnon line.
        assert_eq!(status_private_bytes("Name:\tkthreadd\nState:\tS\n"), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_has_no_private_figure_when_the_build_leaves_the_field_unfilled() {
        use windows::Win32::System::ProcessStatus::PROCESS_MEMORY_COUNTERS_EX2;
        let counters = |working_set, private_working_set| PROCESS_MEMORY_COUNTERS_EX2 {
            WorkingSetSize: working_set,
            PrivateUsage: 700,
            PrivateWorkingSetSize: private_working_set,
            ..Default::default()
        };
        assert_eq!(private_working_set(&counters(500, 90)), Some(90));
        assert_eq!(private_working_set(&counters(500, 0)), None);
        // A process with nothing resident really has none.
        assert_eq!(private_working_set(&counters(0, 0)), Some(0));
    }

    /// Env var that makes [`private_memory_probe_child`] do its work; unset, a
    /// normal test run passes it straight through.
    const PROBE_FILE: &str = "WEFTCUT_PRIVATE_MEMORY_PROBE_FILE";
    const PROBE_MAPPED: usize = 256 << 20;
    const PROBE_PRIVATE: usize = 32 << 20;

    /// The child half of the test below: touches a private allocation and a
    /// file mapping, says so, and holds both until stdin closes.
    #[test]
    #[ignore = "run by private_memory_counts_own_pages_and_not_mapped_file_pages"]
    fn private_memory_probe_child() {
        let Ok(path) = std::env::var(PROBE_FILE) else {
            return;
        };
        let private = vec![1u8; PROBE_PRIVATE];
        let file = std::fs::File::open(&path).unwrap();
        let mapped = map_file(&file, PROBE_MAPPED);
        let mut sum = 0u64;
        for page in (0..PROBE_MAPPED).step_by(4096) {
            // SAFETY: `page` lies inside the live read-only mapping.
            sum += u64::from(unsafe { mapped.add(page).read_volatile() });
        }
        println!(
            "ready {sum} {}",
            private.iter().map(|b| u64::from(*b)).sum::<u64>()
        );
        std::io::Read::read_to_end(&mut std::io::stdin(), &mut Vec::new()).unwrap();
    }

    #[test]
    fn private_memory_counts_own_pages_and_not_mapped_file_pages() {
        use std::io::{BufRead, Write};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mapped.bin");
        let mut file = std::fs::File::create(&path).unwrap();
        let chunk = vec![0xAB_u8; 1 << 20];
        for _ in 0..PROBE_MAPPED / chunk.len() {
            file.write_all(&chunk).unwrap();
        }
        drop(file);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "resources::memory::tests::private_memory_probe_child",
                "--exact",
                "--ignored",
                "--nocapture",
            ])
            .env(PROBE_FILE, &path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        // Kept open until the child exits, so its last writes find a reader.
        let mut lines = std::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let ready = lines
            .by_ref()
            .map(Result::unwrap)
            .any(|line| line.starts_with("ready "));
        assert!(ready, "the probe child never touched its pages");
        let private = private_bytes(Pid::from_u32(child.id()));
        drop(child.stdin.take());
        child.wait().unwrap();
        drop(lines);
        let private = private.expect("the child's private footprint is readable") as usize;
        assert!(
            private >= PROBE_PRIVATE,
            "a touched private allocation is counted: {private}"
        );
        assert!(
            private < PROBE_MAPPED,
            "touched file-backed pages are not private: {private}"
        );
    }

    #[cfg(unix)]
    fn map_file(file: &std::fs::File, len: usize) -> *const u8 {
        use std::os::fd::AsRawFd;
        // SAFETY: a fresh read-only shared mapping of an open file; the child
        // never unmaps it and exits with it.
        let at = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                len,
                libc::PROT_READ,
                libc::MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        assert_ne!(at, libc::MAP_FAILED);
        at.cast()
    }

    #[cfg(windows)]
    fn map_file(file: &std::fs::File, len: usize) -> *const u8 {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Memory::{
            CreateFileMappingW, MapViewOfFile, FILE_MAP_READ, PAGE_READONLY,
        };
        // SAFETY: a read-only view of an open file; the child never unmaps it
        // and exits with it.
        unsafe {
            let section = CreateFileMappingW(
                HANDLE(file.as_raw_handle()),
                None,
                PAGE_READONLY,
                0,
                0,
                windows::core::PCWSTR::null(),
            )
            .unwrap();
            let view = MapViewOfFile(section, FILE_MAP_READ, 0, 0, len);
            assert!(!view.Value.is_null());
            view.Value.cast()
        }
    }

    #[test]
    fn compressed_memory_does_not_erase_reclaimable_pages() {
        let page_size = 16384;
        let free = 8192;
        let inactive = 114688;
        let purgeable = 4096;
        // A compressed-memory Mac with 155648 compressor pages: subtracting
        // them from free + inactive + purgeable saturates to zero despite
        // ~2 GiB of reclaimable pages, so compressor occupancy is not an input.
        assert_eq!(
            reclaimable_bytes(8 * 1024 * 1024 * 1024, page_size, free, inactive, purgeable),
            Some(2080374784)
        );
        // Few reclaimable pages still report low memory.
        assert_eq!(
            reclaimable_bytes(8 * 1024 * 1024 * 1024, 16384, 1024, 2048, 0),
            Some(48 * 1024 * 1024)
        );
    }

    #[test]
    fn failed_or_impossible_queries_are_unknown_but_real_zero_is_valid() {
        assert_eq!(valid_available_bytes(0, 0), None);
        assert_eq!(valid_available_bytes(1024, 2048), None);
        assert_eq!(valid_available_bytes(1024, 0), Some(0));
        assert_eq!(reclaimable_bytes(1024, 0, 1, 0, 0), None);
        assert_eq!(reclaimable_bytes(u64::MAX, 16384, u64::MAX, 1, 0), None);
    }
}
