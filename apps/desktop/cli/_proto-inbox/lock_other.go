//go:build !windows

package main

import (
	"os"
	"syscall"
)

func lockFile(f *os.File) { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_EX) }
