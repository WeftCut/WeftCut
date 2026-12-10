//go:build !windows

package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// ancestry lists this process and its ancestors as "pid:name:start" from
// /proc, start being the boot-relative start time (Linux; elsewhere empty).
func ancestry() []string {
	var out []string
	pid := os.Getpid()
	for i := 0; i < 16 && pid > 1; i++ {
		b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
		if err != nil {
			break
		}
		s := string(b)
		open, end := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
		if open < 0 || end < open {
			break
		}
		fields := strings.Fields(s[end+1:])
		if len(fields) < 20 {
			break
		}
		out = append(out, fmt.Sprintf("%d:%s:%s", pid, s[open+1:end], fields[19]))
		pid, _ = strconv.Atoi(fields[1])
	}
	return out
}

func startOf(pid int) string {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return ""
	}
	s := string(b)
	end := strings.LastIndexByte(s, ')')
	if end < 0 {
		return ""
	}
	if f := strings.Fields(s[end+1:]); len(f) >= 20 {
		return f[19]
	}
	return ""
}
