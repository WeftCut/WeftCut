//go:build windows

package main

import (
	"fmt"
	"os"
	"strconv"
	"syscall"
	"unsafe"
)

// ancestry lists this process and its ancestors as "pid:name:created".
// Windows never rewrites a dead parent's pid in the child's entry and reuses
// pids, so a link is only real if the parent was created before the child.
func ancestry() []string {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer syscall.CloseHandle(snap)
	type entry struct {
		ppid uint32
		name string
	}
	all := map[uint32]entry{}
	var pe syscall.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	for err := syscall.Process32First(snap, &pe); err == nil; err = syscall.Process32Next(snap, &pe) {
		all[pe.ProcessID] = entry{pe.ParentProcessID, syscall.UTF16ToString(pe.ExeFile[:])}
	}
	var out []string
	pid := uint32(os.Getpid())
	var childCreated int64 = 1 << 62
	for i := 0; i < 16; i++ {
		e, ok := all[pid]
		if !ok {
			out = append(out, fmt.Sprintf("%d:?:gone", pid))
			break
		}
		created := createdAt(pid)
		if created > childCreated {
			out = append(out, fmt.Sprintf("%d:%s:REUSED", pid, e.name))
			break
		}
		out = append(out, fmt.Sprintf("%d:%s:%d", pid, e.name, created))
		childCreated = created
		if e.ppid == 0 || e.ppid == pid {
			break
		}
		pid = e.ppid
	}
	return out
}

func createdAt(pid uint32) int64 {
	h, err := syscall.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid)
	if err != nil {
		return 0
	}
	defer syscall.CloseHandle(h)
	var c, e, k, u syscall.Filetime
	if syscall.GetProcessTimes(h, &c, &e, &k, &u) != nil {
		return 0
	}
	return c.Nanoseconds() / 1e9
}

func startOf(pid int) string {
	if c := createdAt(uint32(pid)); c != 0 {
		return strconv.FormatInt(c, 10)
	}
	return ""
}
