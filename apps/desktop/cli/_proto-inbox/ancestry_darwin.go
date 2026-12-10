//go:build darwin

package main

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// macOS has no /proc. One `ps` run lists every process with its parent and
// start time; the stdlib has no call for another process's start time.
func psTable() map[int][3]string {
	out, err := exec.Command("/bin/ps", "-axo", "pid=,ppid=,lstart=,comm=").Output()
	if err != nil {
		return nil
	}
	t := map[int][3]string{}
	for _, line := range strings.Split(string(out), "\n") {
		// pid ppid Dow Mon DD HH:MM:SS YYYY comm...
		f := strings.Fields(line)
		if len(f) < 8 {
			continue
		}
		pid, _ := strconv.Atoi(f[0])
		name := f[7]
		if i := strings.LastIndexByte(name, '/'); i >= 0 {
			name = name[i+1:]
		}
		t[pid] = [3]string{f[1], strings.Join(f[2:7], "_"), name}
	}
	return t
}

// ancestry lists this process and its ancestors as "pid:name:start".
func ancestry() []string {
	t := psTable()
	var out []string
	pid := os.Getpid()
	for i := 0; i < 16 && pid > 1; i++ {
		e, ok := t[pid]
		if !ok {
			break
		}
		out = append(out, strconv.Itoa(pid)+":"+strings.ReplaceAll(e[2], ":", "_")+":"+strings.ReplaceAll(e[1], ":", "."))
		pid, _ = strconv.Atoi(e[0])
	}
	return out
}

func startOf(pid int) string {
	out, err := exec.Command("/bin/ps", "-o", "lstart=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return ""
	}
	return strings.ReplaceAll(strings.Join(strings.Fields(string(out)), "_"), ":", ".")
}
