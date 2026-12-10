//go:build darwin

package main

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// macOS has no /proc, and the standard library reads no other process's start
// time: one `ps` run lists every process with its parent and start.
func ancestry() []string {
	out, err := exec.Command("/bin/ps", "-axo", "pid=,ppid=,lstart=").Output()
	if err != nil {
		return nil
	}
	type row struct{ ppid, start string }
	table := map[string]row{}
	for _, line := range strings.Split(string(out), "\n") {
		// pid ppid Dow Mon DD HH:MM:SS YYYY
		f := strings.Fields(line)
		if len(f) < 7 {
			continue
		}
		table[f[0]] = row{f[1], strings.ReplaceAll(strings.Join(f[2:7], "_"), ":", ".")}
	}
	var chain []string
	pid := strconv.Itoa(os.Getpid())
	for i := 0; i < ancestryDepth && pid != "1" && pid != "0"; i++ {
		r, ok := table[pid]
		if !ok {
			break
		}
		chain = append(chain, pid+":"+r.start)
		pid = r.ppid
	}
	return chain
}
