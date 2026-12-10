//go:build !windows

package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// ancestry lists this process and its ancestors as "pid:name" from /proc
// (Linux; elsewhere it is empty).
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
		out = append(out, fmt.Sprintf("%d:%s", pid, s[open+1:end]))
		fields := strings.Fields(s[end+1:])
		if len(fields) < 2 {
			break
		}
		pid, _ = strconv.Atoi(fields[1])
	}
	return out
}
