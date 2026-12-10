//go:build !windows

package main

import "os"

func readShared(path string) ([]byte, error) { return os.ReadFile(path) }
