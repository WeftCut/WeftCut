import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp, newProject, invokeCmd, tmpDir, forceCloseApp, waitForHook } from './helpers/driver'
import { listing, standInOf } from './helpers/standIn'

// Quitting mid-export cancels the export and waits for that cancel only so
// long (`ExportJobs.drainForQuit`, `QUIT_EXPORT_DRAIN_MS`): a stage that never
// returns must not keep the app from quitting. This export cannot finish: its
// encoder is the E2E build's stand-in, which reads nothing
// (WEFTCUT_E2E_STALLED_ENCODER_MS, at a stall limit the test never reaches).
// Its cancel cannot settle either: the renderer's sink cancel after the abort
// is held for good, so the renderer never reports the job ended. A quit that
// waited for it fails `app.close()` at the harness's close limit
// (process-cleanup.mjs `CLOSE_LIMIT_MS`), which sits above the product's bound.

/** A stall limit far past the test, so the watchdog never ends the export. */
const NEVER_MS = 3_600_000
/** Liveness bound for the stand-in to start (as in ffmpeg-orphans.spec.ts). */
const STARTS_WITHIN_MS = 90_000
/** The confirmation main asks before ending an export (main/index.ts `confirmQuit`). */
const EXPORT_QUESTION = 'An export is unfinished. Cancel it and quit?'

test('quitting ends an export whose cancel never settles, leaving no encoder running and no partial file', async () => {
  test.setTimeout(STARTS_WITHIN_MS + 120_000)
  const { app, page } = await launchApp({ env: { WEFTCUT_E2E_STALLED_ENCODER_MS: String(NEVER_MS) } })
  const outDir = tmpDir('weftcut-export-quit-out-')
  const record = path.join(tmpDir('weftcut-export-quit-record-'), 'quit.json')
  let closed = false
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-export-quit-'), name: 'Quit mid-export', canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } })
    const trackId = await invokeCmd<string>(page, 'add_track')
    await invokeCmd(page, 'add_color_layer', { trackId, color: { r: 0, g: 1, b: 0, a: 1 }, tStartUs: 0, durationUs: 1_000_000 })
    await waitForHook(page, 'exportTimeline')
    // Started, never awaited: the export cannot finish.
    await page.evaluate((a) => {
      const w = window as any
      w.__sinkCancelHeld = false
      w.__weftcutE2EBackendInvokeInterceptor = async (cmd: string, args: unknown, next: (c: string, a: unknown) => Promise<unknown>) => {
        if (cmd !== 'export_video_sink_cancel') return next(cmd, args)
        w.__sinkCancelHeld = true
        return new Promise(() => {})
      }
      void w.__weftcutTest.exportTimeline(a).catch(() => {})
    }, { outputAbsPath: path.join(outDir, 'out.mp4'), settings: { encoderEngine: 'native', audio: { include: false } } })

    const launched = app.process().pid!
    let found: { encoder: number; main: number } | undefined
    await expect
      .poll(() => (found = standInOf(launched)), { timeout: STARTS_WITHIN_MS, message: 'the stand-in encoder starts' })
      .toBeDefined()
      .catch((error) => {
        const rows = listing().split(/\r?\n/).filter((line) => /ffmpeg|electron|\[/i.test(line)).join('\n')
        throw new Error(`${error}\nlaunched pid ${launched}; processes:\n${rows}`)
      })
    const { encoder } = found!

    // The user answers "Cancel export and quit". Main writes down that it
    // asked, and at will-quit whether the encoder still runs: after the app is
    // gone the harness stops leftovers itself, so only main can tell.
    await app.evaluate(({ app, dialog }, { record, encoder, question }) => {
      const fs = process.getBuiltinModule('fs')
      const note = (entry: Record<string, unknown>) => {
        const before = fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) : {}
        fs.writeFileSync(record, JSON.stringify({ ...before, ...entry }))
      }
      const show = dialog.showMessageBox
      dialog.showMessageBox = (async (...args: any[]) => {
        const options = args.at(-1) as { message?: string }
        if (options?.message !== question) return show.apply(dialog, args as any)
        note({ asked: true })
        return { response: 1, checkboxChecked: false }
      }) as typeof show
      app.once('will-quit', () => {
        let running = true
        try { process.kill(encoder, 0) } catch { running = false }
        note({ encoderRunningAtQuit: running })
      })
    }, { record, encoder, question: EXPORT_QUESTION })

    const closing = app.close()
    // The cancel reached the renderer and its sink cancel is held: the job can
    // only end by the quit giving up on it.
    await page.waitForFunction(() => (window as any).__sinkCancelHeld, undefined, { polling: 50, timeout: 30_000 })
    await closing
    closed = true

    expect(JSON.parse(fs.readFileSync(record, 'utf8')), 'the quit asked, and no encoder ran when the app quit').toEqual({ asked: true, encoderRunningAtQuit: false })
    // Neither the destination nor the staging file it is published from.
    expect(fs.readdirSync(outDir).filter((name) => name === 'out.mp4' || name.startsWith('.weftcut-export-'))).toEqual([])
  } finally {
    if (!closed) {
      forceCloseApp(app)
      await app.close().catch(() => {})
    }
  }
})
