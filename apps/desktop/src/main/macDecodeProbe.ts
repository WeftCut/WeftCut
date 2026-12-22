import { app, utilityProcess } from 'electron'
import path from 'node:path'
import { createDecodeProbeProcess, probeDefaults, type DecodeProbeChild } from './decodeProbeProcess'
import { reserveResources } from './resources'

export function spawnDecodeProbe() {
  return utilityProcess.fork(path.join(import.meta.dirname, 'decodeProbe.js'), [], {
    serviceName: 'WeftCut decode probe', stdio: 'ignore',
  })
}

export function killDecodeProbe(child: DecodeProbeChild) {
  // UtilityProcess.kill may send SIGTERM. A blocked driver cannot return
  // to JS for graceful shutdown. Electron clears the PID on exit.
  if (child.pid !== undefined) process.kill(child.pid, 'SIGKILL')
}

export function createMacDecodeProbe() {
  const probe = createDecodeProbeProcess({
    spawn: spawnDecodeProbe,
    kill: killDecodeProbe,
    reserve: () => reserveResources(probeDefaults.threads, probeDefaults.memoryMiB),
  })
  app.once('before-quit', () => probe.stop())
  return probe
}
