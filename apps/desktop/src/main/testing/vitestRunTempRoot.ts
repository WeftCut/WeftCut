// Vitest globalSetup: every unit-test run writes its temp files under one root of
// its own, removed when the run ends. Anything a test leaves behind — a skipped
// cleanup, a failed test, a temp dir made by product code under test — goes with
// the root instead of piling up in the machine's temp dir, which Windows never
// empties. See docs/agents/testing.md § Temp files.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT_PREFIX = 'weftcut-vitest-'
const TEMP_VARS = ['TMPDIR', 'TEMP', 'TMP'] as const

/// A root whose owning run is gone: that run was killed before its teardown.
function isOrphan(name: string): boolean {
  const pid = Number(name.slice(ROOT_PREFIX.length).split('-')[0])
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
  for (const name of readdirSync(systemTemp)) {
    if (name.startsWith(ROOT_PREFIX) && isOrphan(name)) {
      rmSync(join(systemTemp, name), { recursive: true, force: true, maxRetries: 3 })
    }
  }

  const root = mkdtempSync(join(systemTemp, `${ROOT_PREFIX}${process.pid}-`))
  const saved = TEMP_VARS.map((key) => [key, process.env[key]] as const)
  // Set before the pool starts, so every worker inherits it and os.tmpdir()
  // (and native code reading the same variables) resolves under the root.
  for (const key of TEMP_VARS) process.env[key] = root

  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (process.env.WEFTCUT_TEST_KEEP_TMP !== '1') {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
