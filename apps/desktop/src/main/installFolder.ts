import path from 'node:path'
import { isInside } from './fsGuard'

// The folder the installed app lives in, and the guard that keeps the user's
// files out of it. No `electron` import so it stays unit-testable under Vitest.

/** The folder an update or uninstall replaces whole, or null for an
 *  unpackaged run, which no installer owns. Windows' NSIS uninstaller, which
 *  every update runs first, ends in `RMDir /r $INSTDIR` and deletes whatever
 *  the user put there; the macOS updater swaps the whole bundle. */
export function installFolder(app: { packaged: boolean; platform: NodeJS.Platform; execPath: string }): string | null {
  if (!app.packaged) return null
  // <bundle>.app/Contents/MacOS/<exe>
  if (app.platform === 'darwin') return path.resolve(app.execPath, '..', '..', '..')
  return path.dirname(app.execPath)
}

/** True when `picked` would put the user's file or folder inside `install`. */
export function insideInstallFolder(install: string | null, picked: string): boolean {
  return install !== null && isInside(install, picked)
}

/** The refusal an agent reads for a path inside `install`. */
export function installFolderRefusal(picked: string, install: string): string {
  return `${picked} is inside WeftCut's install folder ${install}, which every update and uninstall deletes whole. Ask the user for a location outside it.`
}

/** Runs `pick` until it answers a path outside `install` or is cancelled,
 *  calling `refuse` on each path inside it. `refuse` answers false when the
 *  user gives up, which cancels the pick. */
export async function pickOutsideInstallFolder(
  install: string | null,
  pick: () => Promise<string | null>,
  refuse: (picked: string) => Promise<boolean>,
): Promise<string | null> {
  for (;;) {
    const picked = await pick()
    if (picked === null || !insideInstallFolder(install, picked)) return picked
    if (!await refuse(picked)) return null
  }
}

/** `pickOutsideInstallFolder` for the synchronous pickers. */
export function pickOutsideInstallFolderSync(
  install: string | null,
  pick: () => string | null,
  refuse: (picked: string) => boolean,
): string | null {
  for (;;) {
    const picked = pick()
    if (picked === null || !insideInstallFolder(install, picked)) return picked
    if (!refuse(picked)) return null
  }
}
