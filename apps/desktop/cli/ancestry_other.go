//go:build !linux && !darwin && !windows

package main

func ancestry() []string { return nil }
