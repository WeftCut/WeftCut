// A scratch directory for a unit test, removed when its test file finishes
// (tempDirSetup.ts registers the cleanup for every file).
// The per-run root (vitestRunTempRoot.ts) is the backstop for a worker that dies
// before this cleanup runs.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const minted = new Set<string>()

/// Create a fresh directory under the system temp dir. It is removed after the
/// current test file, whether its tests pass or fail, so it is safe to call from
/// `beforeAll`, `beforeEach` or a test body.
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  minted.add(dir)
  return dir
}

/// Remove every directory `tempDir` created in this file.
/// `WEFTCUT_TEST_KEEP_TMP=1` keeps them for debugging.
export function removeTempDirs(): void {
  if (process.env.WEFTCUT_TEST_KEEP_TMP === '1') return
  for (const dir of minted) {
    // maxRetries: Windows can still hold a handle a test just closed.
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  minted.clear()
}
