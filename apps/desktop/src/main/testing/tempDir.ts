// A scratch directory for a unit test, removed when its test file finishes
// (tempDirSetup.ts registers the cleanup for every file).
// The per-run root (vitestRunTempRoot.ts) is the backstop for a worker that dies
// before this cleanup runs.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const minted = new Set<string>()

/// Whether `WEFTCUT_TEST_KEEP_TMP=1` asks to keep temp files for debugging.
export const keepTempFiles = (): boolean => process.env.WEFTCUT_TEST_KEEP_TMP === '1'

/// Remove `dir` if possible. Cleanup never fails a test or a run: on Windows a
/// handle a test just closed, or one a child process still holds, refuses the
/// delete (EBUSY/EPERM), and whatever stays is swept with the run's root.
export function removeBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Left for the run root's removal or the next run's sweep.
  }
}

/// Create a fresh directory under the system temp dir. It is removed after the
/// current test file, whether its tests pass or fail, so it is safe to call from
/// `beforeAll`, `beforeEach` or a test body.
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  minted.add(dir)
  return dir
}

/// Remove every directory `tempDir` created in this file.
export function removeTempDirs(): void {
  if (keepTempFiles()) return
  for (const dir of minted) removeBestEffort(dir)
  minted.clear()
}
