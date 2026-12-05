// The ffmpeg `scripts/fetch-ffmpeg.mjs` puts under resources/ffmpeg/<os>/, for
// tests that run the real binary. Found by path, never on PATH: CI's unit job
// fetches it but keeps it off PATH (see the `checks` job in electron-ci.yml).
import { existsSync } from 'node:fs'
import { platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const OS_DIR: Record<string, string> = { win32: 'win', darwin: 'mac', linux: 'linux' }

function find(): string | null {
  const dir = OS_DIR[platform()]
  if (!dir) return null
  const bin = join(APP_ROOT, 'resources', 'ffmpeg', dir, platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  return existsSync(bin) ? bin : null
}

/** The shipped ffmpeg's absolute path, or null when it was never fetched. */
export const SHIPPED_FFMPEG: string | null = find()

/** `title` as is, or with the reason a run without the binary skips it: a skip
 *  that says why is seen, three fewer tests in a count are not. */
export function shippedFfmpegTitle(title: string): string {
  return SHIPPED_FFMPEG !== null
    ? title
    : `${title} — SKIPPED: none at resources/ffmpeg/${OS_DIR[platform()] ?? platform()}/ (fetch it with scripts/fetch-ffmpeg.mjs)`
}
