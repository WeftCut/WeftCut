import { describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import setup, { RUN_ROOT_PREFIX } from './vitestRunTempRoot'
import { tempDir } from './tempDir'

/// A pid that belonged to a process which has already exited.
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''])
  return child.pid!
}

/// Run setup() against `dir` as the system temp dir, with cleanup on even when
/// the outer run keeps its temp files.
function pointTempAt(dir: string): void {
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, dir)
  vi.stubEnv('WEFTCUT_TEST_KEEP_TMP', '')
}

describe('the per-run temp root', () => {
  it("is this worker's temp dir: the pool inherited it from globalSetup", () => {
    expect(basename(tmpdir())).toMatch(new RegExp(`^${RUN_ROOT_PREFIX}\\d+-`))
  })

  it('moves the temp dir under its own root and removes it at the end', () => {
    const parent = tempDir('run-root-parent-')
    pointTempAt(parent)
    const teardown = setup()
    const root = tmpdir()
    expect(dirname(root)).toBe(parent)
    expect(root).not.toBe(parent)
    teardown()
    expect(existsSync(root)).toBe(false)
    expect(tmpdir()).toBe(parent)
  })

  it("sweeps a dead run's root and keeps a live run's", () => {
    const parent = tempDir('run-root-parent-')
    const orphan = join(parent, `weftcut-vitest-${deadPid()}-abc123`)
    const live = join(parent, `weftcut-vitest-${process.pid}-def456`)
    mkdirSync(orphan)
    mkdirSync(live)
    pointTempAt(parent)
    const teardown = setup()
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(live)).toBe(true)
    teardown()
  })
})
