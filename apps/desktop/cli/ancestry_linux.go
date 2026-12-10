//go:build linux

package main

import (
	"os"
	"strconv"
	"strings"
)

func ancestry() []string {
	var out []string
	pid := os.Getpid()
	for i := 0; i < ancestryDepth && pid > 1; i++ {
		b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
		if err != nil {
			break
		}
		// "pid (comm) state ppid ... starttime ...": comm may hold spaces and
		// parentheses, so the fields are counted from its last ')'.
		s := string(b)
		end := strings.LastIndexByte(s, ')')
		if end < 0 {
			break
		}
		fields := strings.Fields(s[end+1:])
		if len(fields) < 20 {
			break
		}
		out = append(out, strconv.Itoa(pid)+":"+fields[19])
		pid, _ = strconv.Atoi(fields[1])
	}
	return out
}
