//go:build windows

package main

import (
	"os"
	"strconv"
	"syscall"
	"unsafe"
)

const processQueryLimitedInformation = 0x1000

func ancestry() []string {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer syscall.CloseHandle(snap)
	parents := map[uint32]uint32{}
	var pe syscall.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	for err := syscall.Process32First(snap, &pe); err == nil; err = syscall.Process32Next(snap, &pe) {
		parents[pe.ProcessID] = pe.ParentProcessID
	}
	var out []string
	pid := uint32(os.Getpid())
	var childCreated int64 = 1 << 62
	for i := 0; i < ancestryDepth; i++ {
		ppid, ok := parents[pid]
		created := createdAt(pid)
		// LANDMINE: Windows keeps a dead parent's pid in its child's entry and
		// reuses pids, so the entry may name an unrelated process. A parent is
		// real only if it was created before its child.
		if !ok || created == 0 || created > childCreated {
			break
		}
		out = append(out, strconv.FormatUint(uint64(pid), 10)+":"+strconv.FormatInt(created, 10))
		childCreated = created
		if ppid == 0 || ppid == pid {
			break
		}
		pid = ppid
	}
	return out
}

func createdAt(pid uint32) int64 {
	h, err := syscall.OpenProcess(processQueryLimitedInformation, false, pid)
	if err != nil {
		return 0
	}
	defer syscall.CloseHandle(h)
	var created, exited, kernel, user syscall.Filetime
	if syscall.GetProcessTimes(h, &created, &exited, &kernel, &user) != nil {
		return 0
	}
	return created.Nanoseconds()
}
