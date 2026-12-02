import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { closeSync, existsSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  importAndPlaceMedia,
  invokeCmd,
  launchApp,
  newProject,
  summary,
  tmpDir,
  type ProjectSummary,
} from './helpers/driver'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = process.env.WEFTCUT_TEST_MEDIA || path.resolve(__dirname, '../fixtures/media')
const fixture = (name: string) => path.resolve(MEDIA_DIR, name)

const CASES = [
  { name: 'zero PTS', file: 'test_audio_timing_zero_pts.mkv', startPtsUs: 0 },
  { name: '375 ms first PTS', file: 'test_audio_timing_offset_375ms.mkv', startPtsUs: 375_000 },
]
const SOUND_TIMES_S = [1.125, 3.125, 5.125]
const SILENT_TIMES_S = [0.5, 2.0, 4.0, 5.75]
const LONG_FIXTURE = 'test_audio_timing_long_125s.mkv'
const LONG_SOUND_TIMES_S = [5.25, 60.25, 120.25]
const LONG_SOUND_RANGES_S = [
  { start: 5, end: 5.5 },
  { start: 60, end: 60.5 },
  { start: 120, end: 120.5 },
] as const
const LONG_SILENT_TIMES_S = [2.0, 30.0, 90.0, 124.0]
const LONG_LODS = [
  { pxPerSec: 80, minPps: 62, maxPps: 63 },
  { pxPerSec: 15, minPps: 15, maxPps: 16 },
  { pxPerSec: 8, minPps: 7, maxPps: 8 },
] as const

type AlignmentSummary = ProjectSummary & {
  media: Array<{
    id: string
    start_pts_us: number | null
    video_start_pts_us: number | null
    audio_start_pts_us: number | null
    conform_path: string | null
  }>
}

async function waitForConformPath(page: Page, mediaId: string): Promise<string> {
  let conformPath: string | null = null
  await expect
    .poll(
      async () => {
        const s = (await summary(page)) as AlignmentSummary
        conformPath = s.media.find((m) => m.id === mediaId)?.conform_path ?? null
        return conformPath
      },
      { timeout: 60_000, intervals: [100, 250, 500, 1000] },
    )
    .not.toBeNull()
  return conformPath!
}

const CONFORM_HEADER_BYTES = 28

function conformHeader(fd: number): { sampleRate: number; channels: number; frameCount: number } {
  const header = Buffer.alloc(CONFORM_HEADER_BYTES)
  expect(readSync(fd, header, 0, header.length, 0)).toBe(header.length)
  expect(header.subarray(0, 8).toString('binary')).toBe('VCONF\0\0\0')
  return {
    sampleRate: header.readUInt32LE(12),
    channels: header.readUInt32LE(16),
    frameCount: Number(header.readBigUInt64LE(20)),
  }
}

// Read the exact PCM artifact used by AudioMixer. Keeping this in the e2e
// process avoids testing a second decoder: waveform and preview are compared
// after their independent background jobs have both completed.
function conformRmsAt(file: string, timeS: number, windowMs = 80): number {
  const fd = openSync(file, 'r')
  try {
    const { sampleRate, channels, frameCount } = conformHeader(fd)
    const frames = Math.round((windowMs / 1000) * sampleRate)
    const center = Math.round(timeS * sampleRate)
    const start = Math.max(0, Math.min(frameCount - frames, center - Math.floor(frames / 2)))
    const bytes = Buffer.alloc(frames * channels * 4)
    expect(readSync(fd, bytes, 0, bytes.length, CONFORM_HEADER_BYTES + start * channels * 4)).toBe(bytes.length)
    let sumSq = 0
    const samples = frames * channels
    for (let i = 0; i < samples; i++) {
      const v = bytes.readFloatLE(i * 4)
      sumSq += v * v
    }
    return Math.sqrt(sumSq / samples)
  } finally {
    closeSync(fd)
  }
}

// Search spans, in media seconds, each holding one whole 250 ms tone of the
// zero-PTS fixture (tones at 1 s and 3 s, e2e/README.md) with silence on both
// sides. The fixture is PCM with digital silence, so its edges are sharp.
const SLIP_ISLANDS = [
  { fromS: 0.9, toS: 1.4 },
  { fromS: 2.9, toS: 3.4 },
] as const
// One sample of the fixture's tone already clears this, in the PCM and in any
// waveform peak that holds it; its silence is exactly 0.
const SOUND_LEVEL = 0.01

interface Edges { riseUs: number; fallUs: number }

/// An island's edges in media µs, read sample by sample from the conform PCM
/// the preview plays: the first sounding frame, and the last one.
function conformEdgesUs(file: string, island: { fromS: number; toS: number }): Edges {
  const fd = openSync(file, 'r')
  try {
    const { sampleRate, channels, frameCount } = conformHeader(fd)
    const start = Math.round(island.fromS * sampleRate)
    const end = Math.min(frameCount, Math.round(island.toS * sampleRate))
    const bytes = Buffer.alloc((end - start) * channels * 4)
    expect(readSync(fd, bytes, 0, bytes.length, CONFORM_HEADER_BYTES + start * channels * 4)).toBe(bytes.length)
    let first = -1
    let last = -1
    for (let frame = 0; frame < end - start; frame++) {
      for (let c = 0; c < channels; c++) {
        if (Math.abs(bytes.readFloatLE((frame * channels + c) * 4)) <= SOUND_LEVEL) continue
        if (first < 0) first = frame
        last = frame
        break
      }
    }
    const span = `${island.fromS}..${island.toS}s`
    expect(first, `conform PCM should open ${span} in silence and then sound`).toBeGreaterThan(0)
    expect(last, `conform PCM should close ${span} in silence`).toBeLessThan(end - start - 1)
    return { riseUs: ((start + first) / sampleRate) * 1e6, fallUs: ((start + last) / sampleRate) * 1e6 }
  } finally {
    closeSync(fd)
  }
}

/// Where `layerId`'s strip draws each PCM edge, in COMPOSITION µs: the first
/// (last) time whose peak has sound, searched every half peak within
/// `searchUs` of the composition time that shows the edge's media time with
/// no slip (the layer starting at `tStartUs`, its source at 0). The search
/// must open (close) in silence, or the edge is not in it.
async function stripEdgesUs(
  page: Page,
  layer: { id: string; tStartUs: number },
  pcm: readonly Edges[],
  pxPerSec: number,
  searchUs: number,
): Promise<{ peaksPerSecond: number; edges: Edges[] }> {
  type Sample = { peaksPerSecond: number; rms: number[] }
  const sample = (timesUs: number[]) => page.evaluate(
    (a) => (window as any).__weftcutTest.sampleLayerWaveformRms(a),
    { layerId: layer.id, timesUs, pxPerSec, windowMs: 0 },
  ) as Promise<Sample>
  const { peaksPerSecond } = await sample([layer.tStartUs + pcm[0]!.riseUs])
  const stepUs = 1e6 / peaksPerSecond / 2
  const count = Math.floor((2 * searchUs) / stepUs) + 1
  const around = (mediaUs: number) =>
    Array.from({ length: count }, (_, i) => layer.tStartUs + mediaUs - searchUs + i * stepUs)
  const searches = pcm.flatMap((edge) => [around(edge.riseUs), around(edge.fallUs)])
  const { rms } = await sample(searches.flat())
  const edges = pcm.map((_, island) => {
    const riseTimes = searches[2 * island]!
    const fallTimes = searches[2 * island + 1]!
    const rise = rms.slice(2 * island * count, (2 * island + 1) * count)
    const fall = rms.slice((2 * island + 1) * count, (2 * island + 2) * count)
    const first = rise.findIndex((v) => v > SOUND_LEVEL)
    const last = fall.findLastIndex((v) => v > SOUND_LEVEL)
    expect(first, `island ${island}: the strip should open the rise search in silence, then sound`).toBeGreaterThan(0)
    expect(last, `island ${island}: the strip should sound, then close the fall search in silence`).toBeGreaterThanOrEqual(0)
    expect(last, `island ${island}: the strip should close the fall search in silence`).toBeLessThan(count - 1)
    return { riseUs: riseTimes[first]!, fallUs: fallTimes[last]! }
  })
  return { peaksPerSecond, edges }
}

test.describe('timeline waveform ↔ preview PCM alignment (Electron)', () => {
  let app: ElectronApplication | undefined
  let page: Page
  // Each case owns a project and its background conform/waveform jobs. Do not
  // carry the previous case's renderer subscriptions and decode sessions into
  // a new project; alignment assertions do not exercise workspace switching.
  test.beforeEach(async () => {
    test.skip(
      !CASES.every((c) => existsSync(fixture(c.file))) || !existsSync(fixture(LONG_FIXTURE)),
      'audio timing fixtures not present (run `npm run fixtures`)',
    )
    ;({ app, page } = await launchApp())
  })

  test.afterEach(async () => {
    await app?.close()
    app = undefined
  })

  for (const c of CASES) {
    test(`${c.name}: known sound times agree after both background jobs load`, async () => {
      test.setTimeout(120_000)
      await newProject(page, {
        parentFolder: tmpDir('weftcut-e2e-waveform-align-proj-'),
        name: `e2e-waveform-align-${c.startPtsUs}-${Date.now()}`,
        canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 },
      })
      const { mediaId } = await importAndPlaceMedia(page, { mediaAbsPath: fixture(c.file) })

      // First-PTS is asserted independently, so a fixture accidentally remuxed
      // back to zero cannot make the offset case pass vacuously.
      const imported = ((await summary(page)) as AlignmentSummary).media.find((m) => m.id === mediaId)!
      expect(imported.start_pts_us).toBe(c.startPtsUs)
      expect(imported.video_start_pts_us).toBe(c.startPtsUs)
      expect(imported.audio_start_pts_us).toBe(c.startPtsUs)

      const allTimesS = [...SOUND_TIMES_S, ...SILENT_TIMES_S]
      const [waveform, conformPath] = await Promise.all([
        page.evaluate(
          ({ id, timesUs }) => (window as any).__weftcutTest.sampleWaveformRms({ mediaId: id, timesUs }),
          { id: mediaId, timesUs: allTimesS.map((t) => t * 1_000_000) },
        ) as Promise<{ peaksPerSecond: number; rms: number[] }>,
        waitForConformPath(page, mediaId),
      ])

      for (const [index, timeS] of SOUND_TIMES_S.entries()) {
        const conformRms = conformRmsAt(conformPath, timeS)
        expect(conformRms, `preview PCM should contain sound at ${timeS}s`).toBeGreaterThan(0.05)
        expect(waveform.rms[index], `waveform should show sound at ${timeS}s`).toBeGreaterThan(0.05)
      }
      for (const [index, timeS] of SILENT_TIMES_S.entries()) {
        const conformRms = conformRmsAt(conformPath, timeS)
        expect(conformRms, `preview PCM should be silent at ${timeS}s`).toBeLessThan(0.005)
        expect(
          waveform.rms[SOUND_TIMES_S.length + index],
          `waveform should be flat at ${timeS}s`,
        ).toBeLessThan(0.005)
      }
    })
  }

  // A sub-frame slip must not desynchronize the WAVEFORM from the PCM (ADR 0038).
  // The layer's strip, sampled at composition times (`sampleLayerWaveformRms`),
  // must draw each tone edge at the composition time whose media time
  // (time - t_start + src_in) holds that edge in the conform PCM, before and
  // after a half-frame slip. A strip that ignored the slip, or rounded it to a
  // frame, would draw the edges 16.7 ms off, which is many peaks at this LOD.
  test('a sub-frame source slip leaves waveform ↔ PCM addressing untouched', async () => {
    test.setTimeout(120_000)
    const c = CASES[0]!
    await newProject(page, {
      parentFolder: tmpDir('weftcut-e2e-waveform-slip-proj-'),
      name: `e2e-waveform-slip-${Date.now()}`,
      // 30 fps: a frame is 1600 samples, so 800 samples IS half a frame — a slip that
      // simply cannot be expressed on the composition grid.
      canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 },
    })
    const { mediaId, layerId } = await importAndPlaceMedia(page, { mediaAbsPath: fixture(c.file) })
    const conformPath = await waitForConformPath(page, mediaId)

    const geometryOf = async (id: string) => {
      const s = (await summary(page)) as unknown as {
        tracks: Array<{
          layers: Array<{
            id: string
            t_start_us: number
            t_end_us: number
            params: { src_in_us: number; src_out_us: number }
          }>
        }>
      }
      const l = s.tracks.flatMap((t) => t.layers).find((x) => x.id === id)!
      return { t_start_us: l.t_start_us, t_end_us: l.t_end_us, src_in_us: l.params.src_in_us, src_out_us: l.params.src_out_us }
    }
    // The AV source auto-pairs, so the Audio member is the one to slip.
    const audioLayer = ((await summary(page)) as unknown as {
      tracks: Array<{ layers: Array<{ id: string; params: { kind: string } }> }>
    }).tracks
      .flatMap((t) => t.layers)
      .find((l) => l.params.kind === 'Audio')?.id
    expect(audioLayer, 'the AV source should have auto-paired an Audio layer').toBeTruthy()

    // 16_667 µs is sample 800 — exactly half a 30 fps frame, so only a source slip
    // can express it. Both halves are first trimmed a second short at their out
    // edge so the window has media to slip into. Production `command` channel, so
    // the wire args are camelCase.
    const SLIP_US = 16_667
    const PAIR_OUT_US = 5_000_000
    for (const id of [layerId, audioLayer!]) {
      await invokeCmd(page, 'trim_layer', { layerId: id, edge: 'out', newTUs: PAIR_OUT_US, escapeLink: true })
    }
    const video = await geometryOf(layerId)

    // The strip hook reads the renderer's project store, which follows the
    // command asynchronously: wait until it holds the window under test.
    const storeSrcInUs = () => page.evaluate((id) => {
      const s = (window as any).__weftcutTest.projectStoreSummary()
      for (const comp of Object.values(s?.compositions ?? {}) as Array<{ tracks: Array<{ layers: Array<{ id: string; t_end_us: number; params: { src_in_us?: number } }> }> }>) {
        for (const track of comp.tracks) {
          const layer = track.layers.find((l) => l.id === id)
          if (layer) return { tEndUs: layer.t_end_us, srcInUs: layer.params.src_in_us ?? null }
        }
      }
      return null
    }, audioLayer!)
    await expect.poll(storeSrcInUs, { message: 'the renderer store never showed the trimmed Audio layer' })
      .toEqual({ tEndUs: PAIR_OUT_US, srcInUs: 0 })

    // 3000 px/s asks for the finest LOD; its peak period must resolve the slip.
    const STRIP_PX_PER_SEC = 3_000
    const EDGE_SEARCH_US = 60_000
    const pcm = SLIP_ISLANDS.map((island) => conformEdgesUs(conformPath, island))
    const strip = { id: audioLayer!, tStartUs: video.t_start_us }
    const unslipped = await stripEdgesUs(page, strip, pcm, STRIP_PX_PER_SEC, EDGE_SEARCH_US)
    const peakUs = 1e6 / unslipped.peaksPerSecond
    expect(peakUs, 'the finest waveform LOD should resolve a half-frame slip').toBeLessThanOrEqual(SLIP_US / 8)
    // A sampled time rounds to its peak and the edge sits anywhere inside its
    // first (last) sounding peak: the drawn edge is within two peaks of the PCM's.
    const expectStripMatchesPcm = (edges: Edges[], srcInUs: number, when: string) => {
      edges.forEach((edge, island) => {
        const mediaRise = edge.riseUs - strip.tStartUs + srcInUs
        const mediaFall = edge.fallUs - strip.tStartUs + srcInUs
        expect(Math.abs(mediaRise - pcm[island]!.riseUs),
          `${when}: island ${island} rise drawn at media ${mediaRise} µs, PCM rises at ${pcm[island]!.riseUs} µs`)
          .toBeLessThanOrEqual(2 * peakUs)
        expect(Math.abs(mediaFall - pcm[island]!.fallUs),
          `${when}: island ${island} fall drawn at media ${mediaFall} µs, PCM falls at ${pcm[island]!.fallUs} µs`)
          .toBeLessThanOrEqual(2 * peakUs)
      })
    }

    await invokeCmd(page, 'update_layer_params', {
      layerId: audioLayer,
      patch: { kind: 'Audio', src_in_us: SLIP_US, src_out_us: PAIR_OUT_US + SLIP_US },
    })
    expect(await geometryOf(audioLayer!), 'the slip moves the source window under the shared edges').toEqual({
      t_start_us: video.t_start_us,
      t_end_us: video.t_end_us,
      src_in_us: SLIP_US,
      src_out_us: PAIR_OUT_US + SLIP_US,
    })
    expect(await geometryOf(layerId), 'the video member must not move').toEqual(video)
    await expect.poll(storeSrcInUs, { message: 'the renderer store never showed the slipped Audio layer' })
      .toEqual({ tEndUs: PAIR_OUT_US, srcInUs: SLIP_US })

    const slipped = await stripEdgesUs(page, strip, pcm, STRIP_PX_PER_SEC, EDGE_SEARCH_US)
    // The slip itself, independent of any constant waveform/PCM offset: every
    // drawn edge moves earlier by exactly the slip.
    slipped.edges.forEach((edge, island) => {
      const before = unslipped.edges[island]!
      expect(Math.abs(edge.riseUs - before.riseUs + SLIP_US), `island ${island}: the drawn rise moved ${edge.riseUs - before.riseUs} µs, not -${SLIP_US}`)
        .toBeLessThanOrEqual(2 * peakUs)
      expect(Math.abs(edge.fallUs - before.fallUs + SLIP_US), `island ${island}: the drawn fall moved ${edge.fallUs - before.fallUs} µs, not -${SLIP_US}`)
        .toBeLessThanOrEqual(2 * peakUs)
    })
    expectStripMatchesPcm(unslipped.edges, 0, 'before the slip')
    expectStripMatchesPcm(slipped.edges, SLIP_US, 'after the slip')
  })

  test('125 s sparse markers stay aligned across coarse waveform LODs', async () => {
    test.setTimeout(180_000)
    await newProject(page, {
      parentFolder: tmpDir('weftcut-e2e-waveform-align-proj-'),
      name: `e2e-waveform-align-long-${Date.now()}`,
      canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 },
    })
    const { mediaId } = await importAndPlaceMedia(page, {
      mediaAbsPath: fixture(LONG_FIXTURE),
    })
    const conformPath = await waitForConformPath(page, mediaId)
    const allTimesS = [...LONG_SOUND_TIMES_S, ...LONG_SILENT_TIMES_S]

    // Establish marker truth from the exact conform artifact consumed by the
    // preview mixer. This also guards against accidental fixture changes.
    for (const timeS of LONG_SOUND_TIMES_S) {
      expect(conformRmsAt(conformPath, timeS), `preview PCM sound at ${timeS}s`).toBeGreaterThan(0.05)
    }
    for (const timeS of LONG_SILENT_TIMES_S) {
      expect(conformRmsAt(conformPath, timeS), `preview PCM silence at ${timeS}s`).toBeLessThan(0.005)
    }

    for (const lod of LONG_LODS) {
      const waveform = (await page.evaluate(
        ({ id, timesUs, pxPerSec }) =>
          (window as any).__weftcutTest.sampleWaveformRms({ mediaId: id, timesUs, pxPerSec }),
        {
          id: mediaId,
          timesUs: allTimesS.map((t) => t * 1_000_000),
          pxPerSec: lod.pxPerSec,
        },
      )) as { peaksPerSecond: number; rms: number[] }

      // Prove each request actually selected the intended real producer LOD.
      expect(waveform.peaksPerSecond).toBeGreaterThan(lod.minPps)
      expect(waveform.peaksPerSecond).toBeLessThan(lod.maxPps)
      for (const [index, timeS] of LONG_SOUND_TIMES_S.entries()) {
        expect(
          waveform.rms[index],
          `${lod.pxPerSec}px/s waveform should show the PCM marker at ${timeS}s`,
        ).toBeGreaterThan(0.05)
      }
      for (const [index, timeS] of LONG_SILENT_TIMES_S.entries()) {
        expect(
          waveform.rms[LONG_SOUND_TIMES_S.length + index],
          `${lod.pxPerSec}px/s waveform should be flat at ${timeS}s`,
        ).toBeLessThan(0.005)
      }

      // Locate each island's first/last active peak directly. At a valid exact
      // timebase, quantizing a PCM boundary can move it by at most one peak;
      // the former integer-density metadata misses this window increasingly
      // badly toward 120 s (especially at the 15/8 px/s LODs).
      for (const range of LONG_SOUND_RANGES_S) {
        const expectedFirst = Math.floor(range.start * waveform.peaksPerSecond)
        const expectedLast = Math.ceil(range.end * waveform.peaksPerSecond) - 1
        const candidatePeaks: number[] = []
        for (let peak = expectedFirst - 2; peak <= expectedLast + 2; peak++) {
          candidatePeaks.push(peak)
        }
        const boundary = (await page.evaluate(
          ({ id, timesUs, pxPerSec }) =>
            (window as any).__weftcutTest.sampleWaveformRms({
              mediaId: id,
              timesUs,
              pxPerSec,
              windowMs: 0,
            }),
          {
            id: mediaId,
            // +0.1 keeps Math.round in the requested peak's index cell.
            timesUs: candidatePeaks.map(
              (peak) => ((peak + 0.1) / waveform.peaksPerSecond) * 1_000_000,
            ),
            pxPerSec: lod.pxPerSec,
          },
        )) as { peaksPerSecond: number; rms: number[] }
        const active = candidatePeaks.filter((_, index) => boundary.rms[index]! > 0.01)
        expect(
          active.length,
          `${lod.pxPerSec}px/s active peaks near ${range.start}s`,
        ).toBeGreaterThan(0)
        expect(Math.abs(active[0]! - expectedFirst)).toBeLessThanOrEqual(1)
        expect(Math.abs(active.at(-1)! - expectedLast)).toBeLessThanOrEqual(1)
      }
    }
  })
})
