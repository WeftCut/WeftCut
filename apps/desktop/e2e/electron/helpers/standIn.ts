import { spawnSync } from 'node:child_process'

// The E2E build's stand-in encoder (WEFTCUT_E2E_STALLED_ENCODER_MS,
// src/main/exportE2EStall.ts) seen from outside the app: found by its command
// line among the app's children, and checked for liveness.

/** Marks the stand-in's command line (videosink.rs `stalled_encoder_stand_in`). */
export const STAND_IN = 'rate=1/3600'
/** One process listing's own timeout. */
export const LISTING_TIMEOUT_MS = 30_000

/** `pid ppid command line` for every ffmpeg and Electron process on Windows.
 *  Encoded, because the query's quotes do not survive `-Command` parsing. */
const WINDOWS_LISTING = Buffer.from(
  `Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe' or Name='electron.exe'" | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }`,
  'utf16le',
).toString('base64')

/** Processes as `pid ppid command line`: all of them, or on Windows every
 *  ffmpeg and Electron process. */
export function listing(): string {
  const r =
    process.platform === 'win32'
      ? spawnSync('powershell', ['-NoProfile', '-EncodedCommand', WINDOWS_LISTING], { encoding: 'utf8', timeout: LISTING_TIMEOUT_MS })
      : spawnSync('ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: LISTING_TIMEOUT_MS })
  return `${r.stdout ?? ''}${r.stderr ? `\n[stderr] ${r.stderr}` : ''}${r.error ? `\n[error] ${r.error}` : ''}`
}

/**
 * The stand-in encoder this app spawned, and the process that spawned it: the
 * app's main process, which holds the reaper's pipe or the job. That is the
 * launched process on macOS and Linux; on Windows the launched process is a
 * wrapper and main is its child.
 */
export function standInOf(launched: number): { encoder: number; main: number } | undefined {
  const rows = listing().split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] }] : []
  })
  const mains = new Set([launched, ...rows.filter((row) => row.ppid === launched).map((row) => row.pid)])
  const hit = rows.find((row) => mains.has(row.ppid) && row.args.includes(STAND_IN))
  return hit && { encoder: hit.pid, main: hit.ppid }
}

/** Whether `pid` is running. A check that could not run throws rather than
 *  answering "gone", so a failed query never passes the test for the guard. */
export function alive(pid: number): boolean {
  if (process.platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8', timeout: LISTING_TIMEOUT_MS })
    if (r.error || r.status !== 0) throw new Error(`tasklist for ${pid} failed: status ${r.status}, ${r.error ?? r.stderr}`)
    return new RegExp(`\\b${pid}\\b`).test(r.stdout)
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true // exists, owned by another user
    throw error
  }
}
