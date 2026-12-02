import { test, expect, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, tmpDir, waitForHook } from './helpers/driver'

// The preview past a source's last video frame. A picture clip is placed at
// the length of its longest stream, so on the eostail fixture (10 s of video,
// 11 s of audio) its last second has no video frame. The frame for a time
// there is the stream's last frame, as the export holds it (docs/preview.md
// § Decode). Reached by a single seek from inside the picture, no lane has
// walked there: the session must answer with the last frame, and the ring must
// keep it though it lies behind the lookbehind window.
//
// Needs a VITE_WEFTCUT_E2E=1 build. The software lane needs the native-decode
// component; the Lite lane does not.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = process.env.WEFTCUT_TEST_MEDIA || path.resolve(__dirname, '../fixtures/media')
const SOURCE = path.resolve(MEDIA_DIR, 'test_1080p_30fps_eostail.mp4')
const CANVAS = { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 }
// Inside the picture, far enough from its end that neither lane's ring holds
// the last frame before the seek.
const START_US = 2_000_000
// In the tail: more than the ring's lookbehind (0.5 s) past the last frame's
// end at 10 s, and before the clip ends at 11 s.
const TAIL_US = 10_700_000

interface Probe {
  sourceKind: string
  boundFramePtsUs: number | null
  boundFrameDurationUs: number | null
  ringSize: number
  ringFirstPtsUs: number | null
  ringLastPtsUs: number | null
}

/// The video stream's last two presentation times in source µs (relative to
/// the stream's own start, as the product normalises them), read from the file.
function lastTwoFramesUs(file: string): { lastUs: number; prevUs: number } {
  const out = JSON.parse(execFileSync(process.env.FFPROBE || 'ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=start_pts,time_base:packet=pts',
    '-of', 'json', file,
  ], { encoding: 'utf8', timeout: 30_000 })) as {
    streams: Array<{ start_pts?: number; time_base: string }>
    packets: Array<{ pts?: number }>
  }
  const [num, den] = out.streams[0]!.time_base.split('/').map(Number) as [number, number]
  const start = out.streams[0]!.start_pts ?? 0
  const pts = out.packets.flatMap((p) => (p.pts === undefined ? [] : [p.pts])).sort((a, b) => a - b)
  const us = (ticks: number): number => ((ticks - start) * num * 1_000_000) / den
  return { lastUs: us(pts.at(-1)!), prevUs: us(pts.at(-2)!) }
}

async function probeOf(page: Page, layerId: string): Promise<Probe | null> {
  return page.evaluate(
    (id) => (window as unknown as { __weftcutTest: { activeClipProbe(id?: string): Probe | null } }).__weftcutTest.activeClipProbe(id),
    layerId,
  )
}

async function seek(page: Page, us: number): Promise<void> {
  await page.evaluate(
    (u) => (window as unknown as { __weftcutTest: { weftcutSeekUs(us: number): void } }).__weftcutTest.weftcutSeekUs(u),
    us,
  )
}

/// Poll the probe read-only until the bound frame is the frame for `target`
/// within `[fromUs, toUs)`. Seeking again would restart the scrub debounce.
async function waitForBound(page: Page, layerId: string, kind: string, fromUs: number, toUs: number): Promise<boolean> {
  return page.waitForFunction(
    ({ id, k, from, to }) => {
      const p = (window as unknown as { __weftcutTest: { activeClipProbe(id?: string): Probe | null } }).__weftcutTest.activeClipProbe(id)
      return p !== null && p.sourceKind === k && p.boundFramePtsUs !== null && from <= p.boundFramePtsUs && p.boundFramePtsUs < to
    },
    { id: layerId, k: kind, from: fromUs, to: toUs },
    { timeout: 90_000, polling: 250 },
  ).then(() => true, () => false)
}

const LANES = [
  { name: 'software lane', engine: 'ffmpeg', env: { WEFTCUT_FORCE_HW_LANE: 'software' }, sourceKind: 'sw' },
  { name: 'Lite (WebCodecs)', engine: 'webcodecs', env: {}, sourceKind: 'webcodecs' },
] as const

for (const lane of LANES) {
  test(`preview past the last video frame: a seek into the tail shows the last frame (${lane.name})`, async () => {
    test.skip(!existsSync(SOURCE), `source media not found at ${SOURCE} (set WEFTCUT_TEST_MEDIA)`)
    test.setTimeout(240_000)
    const { lastUs, prevUs } = lastTwoFramesUs(SOURCE)
    // The last frame, told apart from its neighbour without trusting a
    // rounding convention: anything within half a frame of its PTS.
    const half = (lastUs - prevUs) / 2
    const isLast = (ptsUs: number | null | undefined): boolean => ptsUs != null && Math.abs(ptsUs - lastUs) < half
    expect(TAIL_US - 500_000, 'the tail target must lie past the lookbehind of the last frame').toBeGreaterThan(lastUs + 2 * half)

    const { app, page } = await launchApp({ env: { ...lane.env } })
    let pinned = false
    try {
      await newProject(page, { parentFolder: tmpDir('weftcut-e2e-past-end-proj-'), name: 'past-end-' + Date.now(), canvas: CANVAS })
      // The engine is read when the clip is first composited, so pin it first.
      const after = (await invokeCmd(page, 'app_settings_set', { patch: { decode_engine: lane.engine } })) as { decode_engine: string }
      expect(after.decode_engine).toBe(lane.engine)
      pinned = true

      const { layerId, kind } = await importAndPlaceMedia(page, { mediaAbsPath: SOURCE })
      expect(kind).toBe('Video')
      await waitForHook(page, 'activeClipProbe')
      await page.waitForFunction(
        () => {
          try {
            ;(window as unknown as { __weftcutTest: { activeClipProbe(): unknown } }).__weftcutTest.activeClipProbe()
            return true
          } catch {
            return false
          }
        },
        undefined,
        { timeout: 30_000, polling: 250 },
      )

      await test.step('inside the picture: the frame for the start position is bound', async () => {
        await seek(page, START_US)
        const ok = await waitForBound(page, layerId, lane.sourceKind, START_US - 2 * half, START_US + 1)
        expect(ok, `start frame never bound: ${JSON.stringify(await probeOf(page, layerId))}`).toBe(true)
        expect(isLast((await probeOf(page, layerId))?.ringLastPtsUs), 'the ring already held the last frame').toBe(false)
      })

      await test.step('one seek into the tail: the last frame is bound, not a frame from before the seek', async () => {
        await seek(page, TAIL_US)
        const ok = await waitForBound(page, layerId, lane.sourceKind, lastUs - half, lastUs + half)
        expect(ok, `the last frame (${lastUs} µs) never bound at ${TAIL_US}: ${JSON.stringify(await probeOf(page, layerId))}`).toBe(true)
        const capture = (await page.evaluate(
          (id) => (window as unknown as { __weftcutTest: { capturePreviewFrame(id?: string): Promise<{ positionUs: number; clip: Probe | null }> } })
            .__weftcutTest.capturePreviewFrame(id),
          layerId,
        ))
        // The clip sits 1:1 at 0, so the composition time is the source time.
        expect(capture.positionUs, 'the capture composited the tail position').toBeGreaterThanOrEqual(TAIL_US)
        expect(capture.positionUs).toBeLessThan(TAIL_US + 2 * half)
        expect(isLast(capture.clip?.boundFramePtsUs), `captured ${JSON.stringify(capture.clip)}`).toBe(true)
      })

      await test.step('back into the picture: the source still decodes', async () => {
        const back = 5_000_000
        await seek(page, back)
        const ok = await waitForBound(page, layerId, lane.sourceKind, back - 2 * half, back + 1)
        expect(ok, `no frame for ${back} after the tail: ${JSON.stringify(await probeOf(page, layerId))}`).toBe(true)
      })
    } finally {
      if (pinned) await invokeCmd(page, 'app_settings_set', { patch: { decode_engine: 'auto' } }).catch(() => {})
      await app.close()
    }
  })
}
