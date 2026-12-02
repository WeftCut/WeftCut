import { test, expect, type TestInfo } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, tmpDir, waitForHook } from './helpers/driver'

// Runtime verification for the native software-decode ProRes preview (the
// collapsed engine model, ADR 0030). This is the ONE proof that the preview
// Compositor actually acquires a `FfmpegSource` on its SOFTWARE lane for a
// `DecodeRoute::NativeSw`-routed ProRes clip — the whole real-app path (import
// → Rust proxy_decision routes `NativeSw` → PixiPreview.resolveSource resolves
// the ffmpeg engine → Compositor.ensureClip acquires it → FfmpegSource's
// SwTransport rings NV12 as NativeNv12Frames → Nv12Ingest → sprite). Plus an
// SSIM color/decode-correctness check of the rendered preview frame vs an ffmpeg
// reference of the same source frame. NOTE: this natural-content SSIM is
// alignment/decode evidence only — it is structurally blind to a 601↔709
// matrix swap (chroma weighs ~1/6); preview-sw-color.spec.ts is the color gate.
//
// Model: e2e/electron/conformance.spec.ts. Requires a VITE_WEFTCUT_E2E=1
// build (the __weftcutTest hook surface) and the current preview-sw
// native/index.*.node.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = process.env.WEFTCUT_TEST_MEDIA || path.resolve(__dirname, '../fixtures/media')
const PRORES = path.resolve(MEDIA_DIR, 'test_1080p_30fps_prores.mov')

// Composition + probe target. 500 ms @30 fps = source frame 15; the clip is
// placed 1:1 at t=0 (src_in_us=0), so composition-time 500 ms maps to source
// frame 15 exactly (snapFrameFloor(500000,30,1) = 500000 = frame 15 PTS).
const CANVAS = { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 }
const SEEK_US = 500_000
const SSIM_FLOOR = 0.98

/// ffmpeg binary: honor an explicit `FFMPEG` override, else rely on PATH.
/// Returns null when ffmpeg can't be executed at all, so the SSIM step skips
/// rather than failing falsely (the lane-engaged proof stands).
function ffmpegBin(): string | null {
  const cand = process.env.FFMPEG || 'ffmpeg'
  const r = spawnSync(cand, ['-version'], { encoding: 'utf8' })
  return r.status === 0 ? cand : null
}

/// Parse ffmpeg's `ssim` filter log line: `... All:0.987654 (18.9)`.
function parseSsimAll(stderr: string): number | null {
  const m = stderr.match(/All:\s*([0-9]*\.?[0-9]+)/)
  return m ? Number(m[1]) : null
}

interface PreviewFrameCapture {
  pngBase64: string
  positionUs: number
  presentedCompositeCount: number
  clip: {
    boundFramePtsUs: number | null
    boundFrameDurationUs: number | null
    boundFrameSourceKey: string | null
  } | null
}

/// Whether the frame bound for the captured pixels is the one whose display
/// interval holds `targetUs`. Ring bounds alone do not say what was painted.
const coversTarget = (clip: PreviewFrameCapture['clip'], targetUs: number): boolean => {
  if (clip?.boundFramePtsUs == null || clip.boundFrameDurationUs == null) return false
  return clip.boundFramePtsUs <= targetUs && targetUs < clip.boundFramePtsUs + Math.max(1, clip.boundFrameDurationUs)
}

test('preview-sw: Compositor uses the ffmpeg engine\'s software lane for the NativeSw-routed ProRes clip + SSIM', async ({}, testInfo: TestInfo) => {
  test.skip(!existsSync(PRORES), `ProRes fixture not found at ${PRORES} (set WEFTCUT_TEST_MEDIA)`)
  test.setTimeout(240_000)
  const PROJECT_PARENT = tmpDir('weftcut-e2e-preview-sw-proj-')
  const OUT_DIR = tmpDir('weftcut-e2e-preview-sw-')

  // Pin the resolver to the software lane: ProRes is videotoolbox-eligible, so
  // on a ProRes-engine Mac this spec's clip would otherwise ride the HW lane
  // and never exercise the SOFTWARE path it gates. Forcing a lane the addon
  // never advertises ('software' is not an HW lane) leaves the HW resolver no
  // candidate — clean software fallback, every host.
  const { app, page } = await launchApp({ env: { WEFTCUT_FORCE_HW_LANE: 'software' } })
  // Surface renderer console noise — a warning here is a finding.
  const consoleLines: string[] = []
  page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text()}`))
  page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${String(e)}`))

  let toggledOn = false
  try {
    await newProject(page, {
      parentFolder: PROJECT_PARENT,
      name: 'preview-sw-' + Date.now(),
      canvas: CANVAS,
    })

    // ── Pin the ffmpeg (Standard) engine *before* placing the layer ─────────
    // Engine resolution reads `decode_engine` live at acquire
    // (PixiPreview.resolveSource), so it must be set before the clip is
    // first composited. Written through the same `app_settings_set` IPC the UI
    // uses; the backend emits `app_settings:changed` which hydrates the
    // renderer store (read by resolveSource).
    const after = (await invokeCmd(page, 'app_settings_set', {
      patch: { decode_engine: 'ffmpeg' },
    })) as { decode_engine: string }
    expect(after.decode_engine).toBe('ffmpeg')
    toggledOn = true

    // ── Import + place the ProRes clip ──────────────────────────────────────
    const { mediaId, layerId, kind } = await importAndPlaceMedia(page, { mediaAbsPath: PRORES })
    expect(kind).toBe('Video')

    // ── Wait for the async proxy-decision to commit the NativeSw route ──────
    // ProRes routes PreviewSource::NativeFfmpeg → DecodeRoute::NativeSw
    // (proxy_decision.rs) — a still-current, unrelated backend concept (not
    // the deleted frontend tier model): it's the "does this original need a
    // proxy at all" decision, independent of resolveDecodeEngine's ffmpeg/
    // webcodecs choice. Not strictly required for the frontend to acquire
    // (resolveDecodeEngine's ffmpeg branch reads `m.path` directly), but a
    // cheap sanity check that the backend's classification landed — gate the
    // seek on it being live.
    await waitForHook(page, 'mediaDecodeRouteKind')
    await page.waitForFunction(
      (id) => (window as { __weftcutTest: { mediaDecodeRouteKind(m: string): string | null } }).__weftcutTest.mediaDecodeRouteKind(id) === 'native-sw',
      mediaId,
      { timeout: 90_000, polling: 500 },
    )

    // Ensure the PixiPreview bridge is registered (activeClipProbe throws until
    // it is) before we drive a seek.
    await page.waitForFunction(
      () => {
        try {
          ;(window as { __weftcutTest: { activeClipProbe(id?: string): unknown } }).__weftcutTest.activeClipProbe()
          return true
        } catch {
          return false
        }
      },
      undefined,
      { timeout: 30_000, polling: 250 },
    )

    let probe: {
      sourceKind: string
      isSoftware: boolean
      sourceDisposed: boolean
      ringSize: number
      ringFirstPtsUs: number | null
      ringLastPtsUs: number | null
      spriteBound: boolean
      spriteWidth: number
      spriteHeight: number
      boundFramePtsUs: number | null
    } | null = null

    await test.step('P1 — active clip source is a live FfmpegSource (software lane) with the seeked frame decoded + bound', async () => {
      // Seek ONCE into the clip. seek() sets scrubbing=true and re-composites
      // (which runs ensureClip → acquires the FfmpegSource on its software
      // lane); the scrub
      // coalescer then clears scrubbing and issues the real decoder
      // requestFrameAt, whose native session seeks to the target (ProRes is
      // intra) and decodes the frame. Re-seeking on every poll would restart
      // the debounce and starve setAnchorTime, so we seek once and poll
      // read-only. Wait until the ring holds the SEEKED frame AND the sprite
      // is bound to it — the ring surfaces the nearest decoded frame while
      // catching up, so a ring that already holds the target can still sit
      // behind a sprite bound to an earlier frame.
      await page.evaluate(
        (us) => (window as { __weftcutTest: { weftcutSeekUs(us: number): void } }).__weftcutTest.weftcutSeekUs(us),
        SEEK_US,
      )

      const handle = await page.waitForFunction(
        ([id, target]) => {
          const p = (window as { __weftcutTest: { activeClipProbe(id?: string): {
            sourceKind: string; ringSize: number; ringLastPtsUs: number | null; spriteBound: boolean
            boundFramePtsUs: number | null; boundFrameDurationUs: number | null
          } | null } }).__weftcutTest.activeClipProbe(id)
          if (!p) return null
          if (p.sourceKind !== 'sw') return null
          if (p.ringSize < 1) return null
          if (p.ringLastPtsUs == null || p.ringLastPtsUs < target) return null
          if (!p.spriteBound) return null
          if (p.boundFramePtsUs == null || p.boundFrameDurationUs == null) return null
          if (p.boundFramePtsUs > target || target >= p.boundFramePtsUs + Math.max(1, p.boundFrameDurationUs)) return null
          return p
        },
        [layerId, SEEK_US] as const,
        { timeout: 90_000, polling: 200 },
      )
      probe = (await handle.jsonValue()) as typeof probe

      // The whole point: the Compositor's active clip source is a
      // FfmpegSource on its software lane (native software decode), not the
      // WebCodecs SourceHandle or the ffmpeg hardware lane.
      expect(probe!.sourceKind).toBe('sw')
      expect(probe!.isSoftware).toBe(true)
      expect(probe!.sourceDisposed).toBe(false)
      // A decoded frame (NV12 ringed as a NativeNv12Frame) reached the ring,
      // including the seeked target frame…
      expect(probe!.ringSize).toBeGreaterThan(0)
      expect(probe!.ringLastPtsUs).toBeGreaterThanOrEqual(SEEK_US)
      // …and a frame was bound to the sprite at the source's real dimensions.
      expect(probe!.spriteBound).toBe(true)
      expect(probe!.spriteWidth).toBe(CANVAS.width)
      expect(probe!.spriteHeight).toBe(CANVAS.height)
    })

    await test.step('P2 — rendered preview frame matches an ffmpeg reference (SSIM ≥ 0.98)', async () => {
      const ffmpeg = ffmpegBin()
      test.skip(ffmpeg === null, 'ffmpeg not available on PATH (set FFMPEG or FFMPEG_DIR) — P2 skipped; P1 stands')

      // Capture the LIVE composited preview frame at composition resolution,
      // together with the identity of the clip frame bound for those pixels.
      const capture = (await page.evaluate(
        (id) => (window as { __weftcutTest: { capturePreviewFrame(layerId?: string): Promise<PreviewFrameCapture> } }).__weftcutTest.capturePreviewFrame(id),
        layerId,
      )) as PreviewFrameCapture
      const rendered = path.join(OUT_DIR, 'rendered.png')
      writeFileSync(rendered, Buffer.from(capture.pngBase64, 'base64'))
      const capturedTarget = coversTarget(capture.clip, SEEK_US)
      if (!capturedTarget) {
        await testInfo.attach('rendered', { path: rendered, contentType: 'image/png' })
        await testInfo.attach('frame-diagnostics', {
          body: Buffer.from(JSON.stringify({ targetUs: SEEK_US, capture: { ...capture, pngBase64: undefined }, probe }, null, 2)),
          contentType: 'application/json',
        })
      }
      expect(
        capturedTarget,
        `captured frame does not cover target ${SEEK_US}: ${JSON.stringify(capture.clip)}`,
      ).toBe(true)

      // Compare against the source frame the capture says was painted, decoded
      // by ffmpeg. ProRes is intra-only, so ffmpeg's decode index is the
      // presentation index. The preview's NV12 (8-bit 4:2:0) downconvert of
      // the 10-bit source means SSIM is < 1.0 by construction; the structural
      // score must still clear 0.98. The neighbours are scored for the failure
      // message only: one of them winning names an off-by-one, not a pass.
      const boundPtsUs = capture.clip!.boundFramePtsUs!
      const idx = Math.round((boundPtsUs * CANVAS.fpsNum) / (1_000_000 * CANVAS.fpsDen))
      const scores: Array<{ idx: number; ssim: number | null }> = []
      const references: string[] = []
      for (const i of [idx - 1, idx, idx + 1].filter((n) => n >= 0)) {
        const reference = path.join(OUT_DIR, `reference-${i}.png`)
        references.push(reference)
        execFileSync(ffmpeg!, [
          '-y', '-i', PRORES,
          '-vf', `select=eq(n\\,${i})`,
          '-vsync', '0', '-frames:v', '1', reference,
        ])
        const r = spawnSync(ffmpeg!, [
          '-i', rendered, '-i', reference,
          '-lavfi', '[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]ssim',
          '-f', 'null', '-',
        ], { encoding: 'utf8' })
        scores.push({ idx: i, ssim: parseSsimAll(r.stderr) })
      }
      const bound = scores.find((sc) => sc.idx === idx)!
      // eslint-disable-next-line no-console
      console.log(`[preview-sw] SSIM scores: ${JSON.stringify(scores)} → bound frame ${idx}`)
      // Which source and composition time the pixels came from: a low score on
      // every neighbour points at a different source before a different frame.
      const identity = { source: capture.clip!.boundFrameSourceKey, positionUs: capture.positionUs, boundPtsUs }
      if (bound.ssim == null || bound.ssim < SSIM_FLOOR) {
        await testInfo.attach('rendered', { path: rendered, contentType: 'image/png' })
        for (let i = 0; i < references.length; i++) {
          await testInfo.attach(`reference-${scores[i]!.idx}`, { path: references[i]!, contentType: 'image/png' })
        }
        await testInfo.attach('frame-diagnostics', {
          body: Buffer.from(JSON.stringify({ targetUs: SEEK_US, capture: { ...capture, pngBase64: undefined }, probe, scores }, null, 2)),
          contentType: 'application/json',
        })
      }
      expect(bound.ssim, `SSIM of bound frame ${idx} below floor; ${JSON.stringify(identity)} scores=${JSON.stringify(scores)}`).toBeGreaterThanOrEqual(SSIM_FLOOR)
    })

    // Renderer errors during the run are findings.
    const errs = consoleLines.filter((l) => l.startsWith('[error]') || l.startsWith('[pageerror]'))
    // eslint-disable-next-line no-console
    if (errs.length) console.log('[preview-sw] renderer errors during run:\n' + errs.join('\n'))
  } finally {
    // Restore the app-level setting so the run doesn't leave the machine
    // pinned to native (it persists cross-project).
    if (toggledOn) {
      await invokeCmd(page, 'app_settings_set', {
        patch: { decode_engine: 'auto' },
      }).catch(() => {})
    }
    await app.close()
  }
})
