// Vitest globalSetup: every unit-test run writes its temp files under one root of
// its own, removed when the run ends. Anything a test leaves behind — a skipped
// cleanup, a failed test, a temp dir made by product code under test — goes with
// the root instead of piling up in the machine's temp dir, which Windows never
// empties. See docs/agents/testing.md § Temp files.
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keepTempFiles, removeBestEffort } from './tempDir'

export const RUN_ROOT_PREFIX = 'weftcut-vitest-'
const TEMP_VARS = ['TMPDIR', 'TEMP', 'TMP'] as const

/// A root whose owning run is gone: that run was killed before its teardown.
function isOrphan(name: string): boolean {
  const pid = Number(name.slice(RUN_ROOT_PREFIX.length).split('-')[0])
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

export default function setup(): () => void {
  const systemTemp = tmpdir()
  // A kept root stays until a run without the flag sweeps it.
  if (!keepTempFiles()) {
    for (const name of readdirSync(systemTemp)) {
      if (name.startsWith(RUN_ROOT_PREFIX) && isOrphan(name)) removeBestEffort(join(systemTemp, name))
    }
  }

  const root = mkdtempSync(join(systemTemp, `${RUN_ROOT_PREFIX}${process.pid}-`))
  const saved = TEMP_VARS.map((key) => [key, process.env[key]] as const)
  // Set before the pool starts, so every worker inherits it and os.tmpdir()
  // (and native code reading the same variables) resolves under the root.
  for (const key of TEMP_VARS) process.env[key] = root

  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (!keepTempFiles()) removeBestEffort(root)
  }
}
