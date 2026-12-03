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

pub(super) fn available_memory(system: &sysinfo::System) -> Option<f64> {
    #[cfg(target_os = "macos")]
    let available = macos_available_bytes(system.total_memory());
    #[cfg(not(target_os = "macos"))]
    let available = valid_available_bytes(system.total_memory(), system.available_memory());
    available.map(|bytes| bytes as f64 / 1048576.0)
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
