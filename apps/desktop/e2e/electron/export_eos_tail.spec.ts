import { test, expect } from '@playwright/test'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyze } from '../lib/analyze.mjs'
import {
  launchApp,
  newProject,
  driveExport,
  tmpDir,
  exportSsimFloor,
  DECODE_COMPONENT_PRESENT,
} from './helpers/driver'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = process.env.WEFTCUT_TEST_MEDIA || path.resolve(__dirname, '../fixtures/media')
const SOURCE = path.resolve(MEDIA_DIR, 'test_1080p_30fps_eostail.mp4')

// Final GOP spans chunks + 11s audio overhang vs 10s video — the EOS-tail
// deadlock class. The export must COMPLETE (the deadlock pinned the counter),
// plan 330 frames, and keep the drained tail frame-aligned.
test('EOS-tail export completes and keeps the drained tail frame-aligned (Electron)', async () => {
  test.skip(!existsSync(SOURCE), `source media not found at ${SOURCE} (set WEFTCUT_TEST_MEDIA)`)
  // Cost bound only — driveExport's stall probe is what reports WHERE an export
  // wedged, the whole point of this spec, so this timeout must never preempt
  // it. A wedge in finalizing gets a 180 s stall budget, and on the Windows leg
  // the export is over by ~160 s at worst: 134-170 s end to end with one run
  // past 240 s, of which the four-sample scan out to index 270 is ~85 s and
  // runs AFTER the export. Floor ~340 s.
  // See e2e/README.md §Per-test timeout budgets.
  test.setTimeout(420000)
  const PROJECT_PARENT = tmpDir('weftcut-e2e-eostail-proj-')
  const OUTPUT = path.join(tmpDir('weftcut-e2e-eostail-out-'), 'weftcut-e2e-eostail-out.mp4')

  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: PROJECT_PARENT,
      name: 'e2e-eostail-' + Date.now(),
      canvas: { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 },
    })
    const r = await driveExport(page, { mediaAbsPath: SOURCE, outputAbsPath: OUTPUT })
    if (!r.done.ok) throw new Error('exportClip failed: ' + r.done.error)

    const perf = (await page.evaluate(() => (window as any).__weftcutExportPerf ?? null)) as
      | { totalFrames: number; totalDispatched: number }
      | null
    expect(perf, '__weftcutExportPerf must be set after export (E2E build)').not.toBeNull()
    expect(perf!.totalFrames, 'audio-extended 11s composition plans 330 frames').toBe(330)

    // Samples 200 + 270 sit inside the EOS drain region; keep below 300 (the
    // clamp-held overhang frames are last-frame dups by design).
    const SSIM_FLOOR = exportSsimFloor()
    const report = analyze({ output: OUTPUT, source: SOURCE, samples: [30, 150, 200, 270], ssimMin: SSIM_FLOOR })
    const misaligned = report.samples.filter((s: any) => !s.aligned)
    expect(misaligned, JSON.stringify(misaligned)).toHaveLength(0)
    const lowSsim = report.samples.filter((s: any) => s.ssim < SSIM_FLOOR)
    expect(lowSsim, JSON.stringify(lowSsim)).toHaveLength(0)
    expect(report.pass).toBe(true)
  } finally {
    await app.close()
  }
})

/// How many video frames `file` has, counted from its packets.
function videoFrameCount(file: string): number {
  const r = spawnSync(process.env.FFPROBE || 'ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-count_packets',
    '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file,
  ], { encoding: 'utf8', timeout: 60_000 })
  if (r.status !== 0) throw new Error(`ffprobe failed on ${file}: ${r.error?.message ?? r.stderr}`)
  return Number(r.stdout.trim())
}

/// `file`'s video frames as the native session times them: container ticks
/// truncated to µs, the stream's start and each frame alike, then the start
/// subtracted (`ticks_to_source_us` in native/decode/src/media_time.rs).
function nativeFrameTimes(file: string): Array<{ ptsUs: number; durUs: number }> {
  const r = spawnSync(process.env.FFPROBE || 'ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=time_base,start_pts:frame=pts,duration', '-of', 'json', file,
  ], { encoding: 'utf8', timeout: 60_000 })
  if (r.status !== 0) throw new Error(`ffprobe failed on ${file}: ${r.error?.message ?? r.stderr}`)
  const probe = JSON.parse(r.stdout) as {
    streams: Array<{ time_base: string; start_pts?: number }>
    frames: Array<{ pts: number; duration?: number }>
  }
  const stream = probe.streams[0]!
  if (stream.start_pts == null) throw new Error(`ffprobe reports no video start for ${file}`)
  const [num, den] = stream.time_base.split('/').map(Number) as [number, number]
  const us = (ticks: number) => Math.trunc((ticks * num * 1_000_000) / den)
  const origin = us(stream.start_pts)
  return probe.frames.map((f) => {
    // A missing duration would read as a gap after every frame: the test
    // would take a time inside a frame's real interval for a gap.
    if (f.duration == null) throw new Error(`ffprobe reports no duration for the frame at ${f.pts} in ${file}`)
    return { ptsUs: us(f.pts) - origin, durUs: us(f.duration) }
  })
}

// A variable-frame-rate source: each frame lasts one 30 fps step, but frames
// start two steps apart, so on a 60 fps composition some frames fall between
// two frames' intervals. A one-frame export there asks the native session for
// the range [T, T] (a chunk's range ends at its last frame's time), which no
// frame starts in. The frame for T is the one before it; a session that sent
// none left the export waiting for a frame forever.
test('a one-frame export between two frames shows the frame before them on the native lane (Electron)', async () => {
  test.skip(
    process.env.WEFTCUT_DECODE_E2E !== '1',
    'the native export lane is local-only (needs the native-decode component + a VITE_WEFTCUT_E2E=1 build); set WEFTCUT_DECODE_E2E=1 to run',
  )
  test.skip(!DECODE_COMPONENT_PRESENT, 'native-decode component not built; the ffmpeg pin cannot open a session')
  // The wedge this gate exists for parks the export on its first frame;
  // driveExport's stall probe reports it ("STALLED in progress … frozen at
  // f0") after a phase budget of at most 90 s (STALL_MS in helpers/driver.ts),
  // within driveExport's own deadline DRIVE_MS. Around that: launchApp's
  // first-window wait (60 s), and 60 s for generating the source, the
  // one-sample analysis and the close.
  const DRIVE_MS = 170_000
  test.setTimeout(60_000 + DRIVE_MS + 60_000)
  const PROJECT_PARENT = tmpDir('weftcut-e2e-gap-proj-')
  const outDir = tmpDir('weftcut-e2e-gap-out-')
  const SOURCE_GAP = path.join(outDir, 'source.mpg')
  const OUTPUT = path.join(outDir, 'gap.mp4')

  const made = spawnSync(process.env.FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=1',
    '-vf', 'setpts=2*N/(30*TB)', '-fps_mode', 'passthrough',
    '-c:v', 'mpeg2video', '-q:v', '2', '-g', '15', '-bf', '0', '-f', 'mpeg', SOURCE_GAP,
  ], { encoding: 'utf8' })
  expect(made.status, made.stderr).toBe(0)

  // The first composition frame (60 fps, half-up µs grid, as the export snaps
  // its range) inside a gap with a millisecond to spare on both sides, so no
  // µs of rounding can put it in a frame's interval. `k`: the frame before it,
  // taken a few frames in so that it is neither the source's opening frame
  // (what a consumer falls back to) nor next to it.
  const FPS = 60
  const frames = nativeFrameTimes(SOURCE_GAP)
  const gridUs = (i: number) => Math.round((i * 1_000_000) / FPS)
  const MARGIN_US = 1_000
  const inGap = (t: number) => frames.findIndex((f, i) => i + 1 < frames.length
    && f.ptsUs + Math.max(f.durUs, 1) + MARGIN_US <= t && t + MARGIN_US <= frames[i + 1]!.ptsUs)
  const j = Array.from({ length: FPS }, (_, i) => i).findIndex((i) => inGap(gridUs(i)) >= 5)
  expect(j, `no composition frame between two frames' intervals: ${JSON.stringify(frames.slice(0, 8))}`).toBeGreaterThanOrEqual(0)
  const startUs = gridUs(j)
  const k = inGap(startUs)

  const { app, page } = await launchApp()
  let failed = false
  try {
    await newProject(page, {
      parentFolder: PROJECT_PARENT,
      name: 'e2e-gap-' + Date.now(),
      canvas: { width: 320, height: 240, fpsNum: FPS, fpsDen: 1 },
    })
    const r = await driveExport(page, {
      mediaAbsPath: SOURCE_GAP,
      outputAbsPath: OUTPUT,
      // MPEG-2 already routes to the native session under `auto`; the pin
      // keeps it there whatever the routing table decides.
      settings: { decodeEngine: 'ffmpeg' },
      range: { startUs, endUs: gridUs(j + 1) },
    }, { timeout: DRIVE_MS })
    if (!r.done.ok) throw new Error('exportClip failed: ' + r.done.error)

    const perf = (await page.evaluate(() => (window as any).__weftcutExportPerf ?? null)) as
      | { totalFrames: number; nativeHandles: number }
      | null
    expect(perf, '__weftcutExportPerf must be set after export (E2E build)').not.toBeNull()
    expect(perf!.nativeHandles, 'the native session decoded the clip').toBeGreaterThanOrEqual(1)
    expect(perf!.totalFrames, 'one output frame, between two frames').toBe(1)

    // Searched over every source frame, so a wrong frame is named whichever it
    // is: the one after the gap (k + 1), the opening one, or a later one.
    const report = analyze({ output: OUTPUT, source: SOURCE_GAP, samples: [0], window: frames.length - 1 })
    expect(
      report.samples[0].best_match_index,
      `output 0 (source time ${startUs} µs) best-matches source frame ${k}, the last one at or before it`,
    ).toBe(k)
  } catch (error) {
    failed = true
    throw error
  } finally {
    // An export parked on a frame that never comes also keeps the app from
    // closing. The stall is the failure to report, not the close it causes.
    await app.close().catch((closeError) => {
      if (!failed) throw closeError
    })
  }
})

// The picture clip is as long as the audio (11 s), so its last second lies past
// the last video frame. An export of that second alone opens its native session
// on a range that starts past the last frame. The frame for every time there is
// the last one; a session that sent none left the export waiting forever.
test('a tail-only export on the native lane holds the last video frame (Electron)', async () => {
  test.skip(!existsSync(SOURCE), `source media not found at ${SOURCE} (set WEFTCUT_TEST_MEDIA)`)
  test.skip(
    process.env.WEFTCUT_DECODE_E2E !== '1',
    'the native export lane is local-only (needs the native-decode component + a VITE_WEFTCUT_E2E=1 build); set WEFTCUT_DECODE_E2E=1 to run',
  )
  test.skip(!DECODE_COMPONENT_PRESENT, 'native-decode component not built; the ffmpeg pin cannot open a session')
  // Cost bound only (estimated, no green run measured yet): one launch, a
  // 21-frame export, and two 21-candidate analyzer scans. driveExport's stall
  // probe is the failure detector for the hang this gate exists for.
  test.setTimeout(300_000)
  const PROJECT_PARENT = tmpDir('weftcut-e2e-eostail-only-proj-')
  const outDir = tmpDir('weftcut-e2e-eostail-only-out-')
  const OUTPUT = path.join(outDir, 'tail-only.mp4')

  // The reference: the source's last 21 frames, losslessly. Its index 20 is
  // the source's last frame.
  const last = videoFrameCount(SOURCE) - 1
  const reference = path.join(outDir, 'reference.mp4')
  const trimmed = spawnSync(process.env.FFMPEG || 'ffmpeg', [
    '-v', 'error', '-i', SOURCE,
    '-vf', `trim=start_frame=${last - 20}:end_frame=${last + 1},setpts=PTS-STARTPTS`,
    '-an', '-c:v', 'libx264', '-crf', '0', reference,
  ], { encoding: 'utf8' })
  expect(trimmed.status, trimmed.stderr).toBe(0)

  const { app, page } = await launchApp()
  try {
    await newProject(page, {
      parentFolder: PROJECT_PARENT,
      name: 'e2e-eostail-only-' + Date.now(),
      canvas: { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 },
    })
    const r = await driveExport(page, {
      mediaAbsPath: SOURCE,
      outputAbsPath: OUTPUT,
      // The fixture is H.264, which `auto` decodes with WebCodecs: pin the
      // native session, the lane that sent no frame for such a range.
      settings: { decodeEngine: 'ffmpeg' },
      range: { startUs: 10_300_000, endUs: 11_000_000 },
    })
    if (!r.done.ok) throw new Error('exportClip failed: ' + r.done.error)

    const perf = (await page.evaluate(() => (window as any).__weftcutExportPerf ?? null)) as
      | { totalFrames: number; nativeHandles: number }
      | null
    expect(perf, '__weftcutExportPerf must be set after export (E2E build)').not.toBeNull()
    expect(perf!.nativeHandles, 'the native session decoded the clip').toBeGreaterThanOrEqual(1)
    expect(perf!.totalFrames, 'the range plans frames past index 10').toBeGreaterThan(10)

    // The analyzer searches the reference around each sample's own index, up to
    // the reference's last frame: output 0 against all 21 reference frames,
    // output 10 against reference 0..20.
    for (const [sample, window] of [[0, 20], [10, 10]] as const) {
      const report = analyze({ output: OUTPUT, source: reference, samples: [sample], window })
      expect(
        report.samples[0].best_match_index,
        `output ${sample} best-matches the source's last frame (reference 20)`,
      ).toBe(20)
    }
  } finally {
    await app.close()
  }
})
