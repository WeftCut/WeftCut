//go:build windows

package main

import (
	"os"
	"syscall"
	"unsafe"
)

// lockFile takes an exclusive lock on f until it is closed (LockFileEx).
func lockFile(f *os.File) {
	var ol syscall.Overlapped
	const lockfileExclusiveLock = 2
	proc := syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")
	_, _, _ = proc.Call(f.Fd(), lockfileExclusiveLock, 0, 1, 0, uintptr(unsafe.Pointer(&ol)))
}
