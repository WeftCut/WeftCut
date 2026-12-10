package main

import "sync"

// ancestry (one file per OS) lists this process and its ancestors, nearest
// first, each as "pid:start". The start time makes an entry name one process
// for good: a pid alone is reused. The app compares entries as opaque strings
// (ADR 0193), so the format only has to agree with itself on one machine.

// ancestryDepth bounds the walk: a hook runs a few shells below its host.
const ancestryDepth = 16

// hostProcess is the process that started this one: for the stdio server, the
// agent host. Empty when the OS would not say. Read once: a reconnect must
// not cost macOS another `ps` run, and the answer does not change.
var hostProcess = sync.OnceValue(func() string {
	if chain := ancestry(); len(chain) > 1 {
		return chain[1]
	}
	return ""
})
