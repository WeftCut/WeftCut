//! The process whose handle table the worker may read.

use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::Arc,
};
use windows::Win32::{
    Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, FILETIME, HANDLE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
        Threading::{
            GetCurrentProcess, GetProcessTimes, OpenProcess, PROCESS_DUP_HANDLE,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};

/// A pinned source process for shared NT handles. Clones share the same open
/// process object. No PID from a grant is ever used to open a process.
#[derive(Clone, Debug)]
pub struct HandleOwner {
    pid: u32,
    process: Arc<OwnedHandle>,
}

impl HandleOwner {
    /// Use this process's handle table for an embedded consumer.
    pub fn current() -> io::Result<Self> {
        Self::open(std::process::id())
    }

    /// Pin the recorded parent for a child worker. Reject a reused PID by
    /// requiring that the opened process was created strictly before this one.
    /// An ambiguous creation time fails closed.
    pub fn parent() -> io::Result<Self> {
        Self::older_process(parent_pid()?)
    }

    fn older_process(pid: u32) -> io::Result<Self> {
        let owner = Self::open(pid)?;
        // SAFETY: the current-process pseudo-handle is borrowed only for the query.
        let current = unsafe { GetCurrentProcess() };
        if created(HANDLE(owner.process.as_raw_handle()))? >= created(current)? {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "parent identity is ambiguous",
            ));
        }
        Ok(owner)
    }

    fn open(pid: u32) -> io::Result<Self> {
        // SAFETY: OpenProcess returns a new real handle on success. Transfer
        // its sole close obligation to OwnedHandle, never to the caller's PID.
        let process = unsafe {
            let h = OpenProcess(
                PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                pid,
            )?;
            OwnedHandle::from_raw_handle(h.0)
        };
        Ok(Self {
            pid,
            process: Arc::new(process),
        })
    }

    /// Compare this identity with the grant before duplicating any values.
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Duplicate one unsigned NT handle value from this owner into this
    /// process. The original stays with its owner. Reject pseudo-handles,
    /// tagged aliases and values outside the Windows handle value range.
    pub fn duplicate(&self, value: u64) -> io::Result<OwnedHandle> {
        // NT handles use the low 32 bits even across bitness. Never let two
        // different wire values alias one slot through truncation or tag bits.
        if value == 0 || value > 0x7fff_ffff || value & 3 != 0 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let source =
            crate::handle_from_bytes(&value.to_le_bytes()).ok_or(io::ErrorKind::InvalidInput)?;
        let mut copy = HANDLE::default();
        // SAFETY: the source process stays open. Windows validates the opaque
        // value in that table. No source handle is closed. Only a successful,
        // non-inheritable duplicate in this process becomes an OwnedHandle.
        unsafe {
            DuplicateHandle(
                HANDLE(self.process.as_raw_handle()),
                source,
                GetCurrentProcess(),
                &mut copy,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            )?;
            Ok(OwnedHandle::from_raw_handle(copy.0))
        }
    }
}

fn created(process: HANDLE) -> io::Result<(u32, u32)> {
    let mut start = FILETIME::default();
    // SAFETY: the caller holds the process handle and all four FILETIME
    // outputs are distinct writable objects for the duration of the call.
    unsafe {
        GetProcessTimes(
            process,
            &mut start,
            &mut FILETIME::default(),
            &mut FILETIME::default(),
            &mut FILETIME::default(),
        )?
    };
    Ok((start.dwHighDateTime, start.dwLowDateTime))
}

fn parent_pid() -> io::Result<u32> {
    let mut entry = PROCESSENTRY32W {
        dwSize: u32::try_from(std::mem::size_of::<PROCESSENTRY32W>())
            .map_err(|_| io::ErrorKind::InvalidInput)?,
        ..Default::default()
    };
    // SAFETY: a successful snapshot transfers a real closeable handle.
    // Keep it live for enumeration. The sized entry is writable throughout.
    unsafe {
        let h = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?;
        let _snapshot = OwnedHandle::from_raw_handle(h.0);
        Process32FirstW(h, &mut entry)?;
        while entry.th32ProcessID != std::process::id() {
            Process32NextW(h, &mut entry)?;
        }
    }
    Ok(entry.th32ParentProcessID)
}

#[cfg(test)]
mod tests;
