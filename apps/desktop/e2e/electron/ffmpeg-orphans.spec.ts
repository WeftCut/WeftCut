import { test, expect } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { launchApp, newProject, invokeCmd, tmpDir, forceCloseApp, waitForHook } from './helpers/driver'
import { createMotif } from './helpers/motif'

// An app that dies with a child running takes the child with it
// (native/src/guard.rs): on macOS and Linux the reaper beside the addon stops
// it once the app's end of its pipe closes, on Windows the app's kill-on-close
// job does. Two children only the guard can end once the app is gone:
//
// - the E2E build's stalled stand-in encoder (WEFTCUT_E2E_STALLED_ENCODER_MS),
//   which reads nothing and runs until stopped;
// - the Motif reader utility, frozen (SIGSTOP / NtSuspendProcess). A running
//   reader exits once main is gone; a stuck one never notices.
//
// The app is killed outright (SIGKILL / TerminateProcess), so nothing in it
// runs a stop. The check after the kill is synchronous on purpose: it holds
// this worker's event loop, so the harness's own cleanup of the dead app's
// processes (process-cleanup.mjs, on the 'close' event) cannot run first and
// pass the test for the guard.

/** Marks the stand-in's command line (videosink.rs `stalled_encoder_stand_in`). */
const STAND_IN = 'rate=1/3600'
/** Liveness limits, not timings: far above the guard's stop (reaper
 *  `STOP_GRACE`, 2 s) and above one process listing's own timeout, so a slow
 *  runner cannot fail them while a guard that never stops the encoder still does. */
const GONE_WITHIN_MS = 45_000
const STARTS_WITHIN_MS = 90_000
const LISTING_TIMEOUT_MS = 30_000

/** `pid ppid command line` for every ffmpeg and Electron process on Windows.
 *  Encoded, because the query's quotes do not survive `-Command` parsing. */
const WINDOWS_LISTING = Buffer.from(
  `Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe' or Name='electron.exe'" | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }`,
  'utf16le',
).toString('base64')

/** Processes as `pid ppid command line`: all of them, or on Windows every
 *  ffmpeg and Electron process. */
function listing(): string {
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
function standInOf(launched: number): { encoder: number; main: number } | undefined {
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
function alive(pid: number): boolean {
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

const pause = new Int32Array(new SharedArrayBuffer(4))

/** Block this worker until `pid` is gone or GONE_WITHIN_MS has passed. */
function goneAfterKill(pid: number): { gone: boolean; elapsedMs: number } {
  const killed = Date.now()
  while (alive(pid) && Date.now() - killed < GONE_WITHIN_MS) Atomics.wait(pause, 0, 0, 100)
  return { gone: !alive(pid), elapsedMs: Date.now() - killed }
}

/** Every thread of `pid` stopped: it can act on nothing, a broken channel to
 *  main included. Windows has no SIGSTOP; NtSuspendProcess is its equivalent. */
function freeze(pid: number): void {
  if (process.platform !== 'win32') {
    process.kill(pid, 'SIGSTOP')
    return
  }
  const script = Buffer.from(
    `Add-Type -Namespace Wc -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(System.IntPtr h); [DllImport("kernel32.dll", SetLastError=true)] public static extern System.IntPtr OpenProcess(int a, bool i, int p);'
$h = [Wc.Nt]::OpenProcess(0x0800, $false, ${pid})
if ($h -eq [IntPtr]::Zero) { 'open failed'; exit 1 }
$status = [Wc.Nt]::NtSuspendProcess($h)
if ($status -ne 0) { "NtSuspendProcess $status"; exit 1 }`,
    'utf16le',
  ).toString('base64')
  const r = spawnSync('powershell', ['-NoProfile', '-EncodedCommand', script], { encoding: 'utf8', timeout: LISTING_TIMEOUT_MS })
  if (r.error || r.status !== 0) throw new Error(`could not suspend ${pid}: status ${r.status}, ${r.error ?? r.stdout}${r.stderr}`)
}

const READER_SERVICE = 'WeftCut Motif reader'
const READER_MOTIF = { id: 'orphan-reader', name: 'Orphan reader', version: 1, size: [64, 64], default_duration_s: 1, props_schema: {} }
const READER_MOTIF_HTML = `<!doctype html><html><body style="margin:0"><script>
  motif.define({ frame(t) { document.body.style.background = 'rgb(60,' + Math.floor(t * 200) + ',140)'; }});
</script></body></html>`

test('an app killed mid-export leaves no ffmpeg running', async () => {
  test.setTimeout(STARTS_WITHIN_MS + GONE_WITHIN_MS + 60_000)
  const { app, page } = await launchApp({ env: { WEFTCUT_E2E_STALLED_ENCODER_MS: '600000' } })
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-orphans-'), name: 'Orphans', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const trackId = await invokeCmd<string>(page, 'add_track')
    await invokeCmd(page, 'add_color_layer', { trackId, color: { r: 0, g: 0, b: 1, a: 1 }, tStartUs: 0, durationUs: 1_000_000 })
    await waitForHook(page, 'exportTimeline')
    const args = {
      outputAbsPath: path.join(tmpDir('weftcut-orphans-out-'), 'out.mp4'),
      settings: { encoderEngine: 'native', audio: { include: false } },
    }
    // Started, never awaited: the export cannot finish, and the app dies under it.
    await page.evaluate((a) => {
      void (window as any).__weftcutTest.exportTimeline(a).catch(() => {})
    }, args)

    const launched = app.process().pid!
    let found: { encoder: number; main: number } | undefined
    await expect
      .poll(() => (found = standInOf(launched)), { timeout: STARTS_WITHIN_MS, message: 'the stand-in encoder starts' })
      .toBeDefined()
      .catch((error) => {
        const rows = listing().split(/\r?\n/).filter((line) => /ffmpeg|electron|\[/i.test(line)).join('\n')
        throw new Error(`${error}\nlaunched pid ${launched}; processes:\n${rows}`)
      })
    const { encoder, main } = found!

    process.kill(main, 'SIGKILL') // TerminateProcess on Windows: no tree, no stop.

    const { gone, elapsedMs } = goneAfterKill(encoder)
    expect(gone, `ffmpeg ${encoder} still running ${elapsedMs} ms after the app was killed`).toBe(true)
  } finally {
    forceCloseApp(app)
    await app.close().catch(() => {})
  }
})

test('an app killed with its Motif reader frozen leaves no reader running', async () => {
  test.setTimeout(STARTS_WITHIN_MS + GONE_WITHIN_MS + 60_000)
  const { app, page } = await launchApp()
  let reader = 0
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-orphans-'), name: 'Orphan reader', canvas: { width: 64, height: 64, fpsNum: 30, fpsDen: 1 } })
    if (process.platform === 'win32') {
      // Windows reads through shared textures and runs the reader only when
      // that lane answers unavailable.
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('motif:read')
        ipcMain.handle('motif:read', async () => ({ kind: 'unavailable', reason: 'read', generation: 0 }))
      })
    }
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: true } })
    const motifId = await createMotif(page, READER_MOTIF, READER_MOTIF_HTML)
    await waitForHook(page, 'addMotifLayer')
    await page.evaluate((id) => (window as any).__weftcutTest.addMotifLayer({ motifId: id, durationUs: 1_000_000 }), motifId)
    await expect
      .poll(
        async () => (reader = await app.evaluate(({ app }, name) =>
          app.getAppMetrics().find((m) => m.type === 'Utility' && m.name === name && m.pid > 0)?.pid ?? 0, READER_SERVICE)),
        { timeout: STARTS_WITHIN_MS, message: 'the Motif reader starts' },
      )
      .toBeGreaterThan(0)
    const main = await app.evaluate(() => process.pid)

    freeze(reader)
    process.kill(main, 'SIGKILL') // TerminateProcess on Windows: no tree, no stop.

    const { gone, elapsedMs } = goneAfterKill(reader)
    expect(gone, `Motif reader ${reader} still running ${elapsedMs} ms after the app was killed`).toBe(true)
  } finally {
    forceCloseApp(app)
    await app.close().catch(() => {})
    // A frozen survivor ends nowhere else.
    if (reader && alive(reader)) process.kill(reader, 'SIGKILL')
  }
})
