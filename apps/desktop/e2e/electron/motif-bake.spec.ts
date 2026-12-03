import { test, expect } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { supportsMotifSharedTextures } from './helpers/motif-gpu'
import { createMotif } from './helpers/motif'
import { expectCleanPreviousSession } from './helpers/previousSession'
import type { MotifBakeSnapshot } from '../../src/shared/motifs/baking'
import { hashCacheKey } from '../../src/shared/motifs/cacheKey'

interface CaptureDiagnostics {
  captures: number;
  pageLoads: number;
  lanes: { motifId: string; contentHash: string; captures: number; pageLoads: number }[];
}
const capturesFor = (stats: CaptureDiagnostics, motifId: string) => stats.lanes.filter(lane => lane.motifId === motifId).reduce((n, lane) => n + lane.captures, 0)

const addon = fileURLToPath(new URL('../../native/index.js', import.meta.url))

test('Pre-bake now moves a clip ahead of unfinished background work @serial', async () => {
  test.setTimeout(120_000)
  // One host: order shows only when clips wait for the same host. With two,
  // the background clip bakes on its own beside the promoted one.
  const { app, page } = await launchApp({ env: { WEFTCUT_MOTIF_CAPTURE: 'bitmap', WEFTCUT_MOTIF_TUNING: 'captureHosts=1' } })
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-bake-order-'), name: 'Ordered preparation',
      canvas: { width: 64, height: 64, fpsNum: 30, fpsDen: 1 } })
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: false } })
    const layers: { layerId: string; key: string }[] = []
    for (let i = 0; i < 3; i++) {
      // Clip i paints rgb(50 + 50 i, 2 x frame, 100), so a frame's pixels name its clip.
      const motifId = await createMotif(page, { name: `Ordered ${i}`, version: 1,
        size: [64, 64], default_duration_s: 2, props_schema: {} },
        `<!doctype html><body><script>motif.define({frame(t){document.body.style.background='rgb(${50+i*50},'+Math.floor(t*60)+',100)'}})</script>`)
      const layerId = await page.evaluate(motifId => (window as any).__weftcutTest.addMotifLayer({ motifId, durationUs: 2_000_000 }), motifId)
      const key = await page.evaluate(id => (window as any).__weftcutTest.cacheKeyForLayer(id), layerId)
      layers.push({ layerId, key })
    }
    await app.evaluate(({ ipcMain }, addon) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const original = native.motifConvert
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const state = {
        /** The clip of every frame the bake encodes, in the order the encodes begin. */
        encodes: [] as number[],
        /** The clip the bake reached first; its encodes wait at the gate. */
        active: null as number | null,
        held: false,
        /** Cache keys of the promotions main has applied. */
        promoted: [] as string[],
        release,
      }
      ;(globalThis as any).__bakeOrderGate = state
      // A bake encodes a bitmap's paint, a display's live write its picture.
      native.motifConvert = async (...args: any[]) => {
        const [pixels, width, height, from, to] = args
        if (to === 'frame') {
          const at = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
          const clip = Math.round(((from === 'rgba' ? pixels[at] : pixels[at + 2]) - 50) / 50)
          // The paused preview stores the frame under the playhead, frame 0; a
          // later frame is the bake's.
          if (pixels[at + 1] >= 4) {
            state.encodes.push(clip)
            state.active ??= clip
            // A clip finishes before the next starts, and the bake keeps several
            // frames in flight: holding every encode of this clip stops the bake.
            if (clip === state.active) { state.held = true; await gate }
          }
        }
        return original(...args)
      }
      for (const channel of ['backend:invoke', 'backend:invokePublished']) {
        const handler = ipcMain._invokeHandlers.get(channel)!
        ipcMain._invokeHandlers.set(channel, async (event: any, request: any) => {
          const answer = await handler(event, request)
          if (request.channel === 'motif_bake_reconcile') state.promoted.push(...(request.args?.plan?.promoteKeys ?? []))
          return answer
        })
      }
    }, addon)
    const gateState = () => app.evaluate(() => {
      const { encodes, active, held, promoted } = (globalThis as any).__bakeOrderGate
      return { encodes: [...encodes] as number[], active: active as number | null, held: held as boolean, promoted: [...promoted] as string[] }
    })
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: true } })
    await expect.poll(async () => (await gateState()).held, { timeout: 30_000 }).toBe(true)
    const read = () => invokeCmd<MotifBakeSnapshot>(page, 'motif_bake_snapshot')
    const before = await read()
    const held = await gateState()
    const active = layers[held.active!]!
    const targetClip = layers.findLastIndex((_, clip) => !held.encodes.includes(clip))
    const target = layers[targetClip]!
    expect(active).toBeTruthy(); expect(target).toBeTruthy()
    await page.evaluate(id => (window as any).__weftcutTest.revealLayer({ layerId: id }), target.layerId)
    const block = page.locator(`[data-layer-id="${target.layerId}"]`)
    await block.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Pre-bake now', exact: true }).click()
    // The bake resumes only once main has the promotion, so what it bakes next
    // is main's choice and not a race with the click.
    await expect.poll(async () => (await gateState()).promoted, { timeout: 30_000 }).toContain(target.key)
    await app.evaluate(() => (globalThis as any).__bakeOrderGate.release())
    await expect.poll(async () => (await read()).statuses[target.key]?.phase, { timeout: 40_000 }).toBe('ready')
    // A lower bound, so a late reading cannot fail it: the interrupted clip kept its frames.
    expect((await read()).statuses[active.key]!.done).toBeGreaterThanOrEqual(before.statuses[active.key]!.done)
    await expect.poll(async () => Object.values((await read()).statuses).every(s => s.phase === 'ready'), { timeout: 60_000 }).toBe(true)
    // Order is read from the encodes, not from two status readings: the promoted
    // clip's last frame is encoded before the interrupted clip's last.
    const { encodes } = await gateState()
    expect(encodes).toContain(targetClip)
    expect(encodes.lastIndexOf(targetClip)).toBeLessThan(encodes.lastIndexOf(held.active!))
  } finally {
    await app.evaluate(() => (globalThis as any).__bakeOrderGate?.release()).catch(() => {})
    await app.close()
  }
})

for (const missingFrame of [null, 7] as const) {
test(`Motif pre-bake survives a cold app restart and captures only missing frames (${missingFrame ?? 'complete'}) @serial`, async () => {
  test.setTimeout(120_000)
  const userDataDir = tmpDir('weftcut-bake-reopen-user-')
  let running = await launchApp({ userDataDir, env: { WEFTCUT_MOTIF_CAPTURE: 'bitmap' } })
  try {
    await newProject(running.page, {
      parentFolder: tmpDir('weftcut-bake-reopen-project-'), name: 'persistent-bake',
      canvas: { width: 480, height: 480, fpsNum: 30, fpsDen: 1 },
    })
    await invokeCmd(running.page, 'app_settings_set', { patch: { prebake_motifs: true } })
    await waitForHook(running.page, 'prebakeLayerAndWait')
    const layerId = await running.page.evaluate(() => (window as any).__weftcutTest.addMotifLayer({
      motifId: 'countdown', durationUs: 1_000_000, props: { seconds: 1 },
    })) as string
    const key = await running.page.evaluate(layerId => (window as any).__weftcutTest.cacheKeyForLayer(layerId), layerId) as string
    await expect.poll(async () => (await invokeCmd<MotifBakeSnapshot>(running.page, 'motif_bake_snapshot')).statuses[key]?.phase,
      { timeout: 30_000 }).toBe('ready')
    const projectPath = await invokeCmd<string>(running.page, 'workspace_dir')
    const baked = { hashDir: path.join(projectPath, 'Cache', 'raster', hashCacheKey(key)) }
    const stamps = await Promise.all(Array.from({ length: 30 }, (_, f) =>
      fs.stat(path.join(baked.hashDir, `${f}.wfrm`)).then(s => s.mtimeMs),
    ))
    await running.app.close()
    if (missingFrame !== null) await fs.unlink(path.join(baked.hashDir, `${missingFrame}.wfrm`))
    running = await launchApp({ userDataDir, env: { WEFTCUT_MOTIF_CAPTURE: 'bitmap' } })
    await expectCleanPreviousSession(running.page, userDataDir)
    await waitForHook(running.page, 'motifReopenProject')
    // Install before opening the project: the new renderer has no cached or
    // in-flight frame reads yet. Clearing L0 after prewarming is insufficient,
    // because an existing broker request can refill it and bypass this read.
    // Replay a stale miss from the Motif frame reader (every lane) although
    // frame 0 is persisted and was never reported to main. Main must recheck
    // the committed address instead of capturing it again.
    await running.page.evaluate(hash => {
      ;(globalThis as any).__staleMotifMissDelivered = false
      ;(globalThis as any).__weftcutE2EMotifReadInterceptor = (address: { hash: string; frame: number }, _div: number, next: () => Promise<ImageBitmap | null>) => {
        if (address.hash === hash && address.frame === 0 && !(globalThis as any).__staleMotifMissDelivered) {
          ;(globalThis as any).__staleMotifMissDelivered = true
          return Promise.resolve(null)
        }
        return next()
      }
    }, hashCacheKey(key))
    await invokeCmd(running.page, 'motif_capture_diagnostics', { reset: true })
    await running.page.evaluate(path => (window as any).__weftcutTest.motifReopenProject({ path }), projectPath)
    await waitForHook(running.page, 'weftcutSampleComposite')
    await expect.poll(() => running.page.evaluate(async () => {
      try { await (window as any).__weftcutTest.weftcutSampleComposite(240, 240); return true }
      catch { return false }
    }), { timeout: 15_000 }).toBe(true)
    await waitForHook(running.page, 'renderMotifSpriteFrames')
    // Exercise the real reader for every frame with a new renderer/L0 cache.
    await running.page.evaluate(async () => {
      await (window as any).__weftcutTest.renderMotifSpriteFrames({
        motifId: 'countdown', fpsNum: 30, fpsDen: 1, durationUs: 1_000_000, props: { seconds: 1 },
        times: Array.from({ length: 30 }, (_, i) => ({ tInLayerUs: Math.round(i * 1_000_000 / 30) })),
      })
    })
    // Observe automatic recovery, without a manual pre-bake that could conceal
    // a broken startup declaration. Seeking must retain persisted completion.
    await expect.poll(async () => (await invokeCmd<MotifBakeSnapshot>(running.page, 'motif_bake_snapshot')).statuses[key]?.phase,
      { timeout: 30_000 }).toBe('ready')
    await running.page.evaluate(layerId => (window as any).__weftcutTest.revealLayer({ layerId }), layerId)
    // The one-second fixture is too narrow for the status dot at default zoom.
    // Raw pointer at the clip's box rather than `locator.hover()`: that scrolls
    // the target into view first, and a clip at t = 0 sits at the scroll
    // origin, where the scroll can slide it under the sticky header column and
    // the hover never lands. Alt+wheel zooms anywhere on the timeline.
    const clip = await running.page.locator(`[data-layer-id="${layerId}"]`).boundingBox()
    if (!clip) throw new Error('the Motif clip has no layout box')
    await running.page.mouse.move(clip.x + clip.width / 2, clip.y + clip.height / 2)
    // Alt, not Ctrl: Alt+wheel keeps the wheel's own rate, so one event widens
    // the clip about 3.3x, while a Ctrl event is held to the tunable step cap
    // (`lib/ctrlWheelZoom.ts`).
    await running.page.keyboard.down('Alt')
    await running.page.mouse.wheel(0, -1200)
    await running.page.keyboard.up('Alt')
    const dot = running.page.locator(`[data-layer-id="${layerId}"] .motif-bake-dot`)
    for (const us of [900_000, 100_000, 700_000, 0]) {
      await running.page.evaluate(({ key, us }) => {
        const h = (window as any).__weftcutTest
        h.clearMotifCacheKey(key)
        h.weftcutSeekUs(us)
      }, { key, us })
      // The sample composites the frame at the new position, so the dot is read
      // after the seek and the cleared cache have reached the preview.
      await running.page.evaluate(() => (window as any).__weftcutTest.weftcutSampleComposite(240, 240))
      await expect(dot).toHaveAttribute('title', 'Baked')
    }
    expect(await running.page.evaluate(() => (globalThis as any).__staleMotifMissDelivered)).toBe(true)
    const diagnostics = await invokeCmd<CaptureDiagnostics>(running.page, 'motif_capture_diagnostics')
    expect(capturesFor(diagnostics, 'countdown')).toBe(missingFrame === null ? 0 : 1)
    const after = await Promise.all(Array.from({ length: 30 }, (_, f) =>
      fs.stat(path.join(baked.hashDir, `${f}.wfrm`)).then(s => s.mtimeMs),
    ))
    for (let f = 0; f < 30; f++) {
      if (f !== missingFrame) expect(after[f]).toBe(stamps[f])
    }
  } finally { await running.app.close() }
})
}

// The quit stops the Motif reader utility. Ended by a signal, its death would
// reach `child-process-gone` as `killed` and the next start would report a
// failed process (MotifReaderService.stop). Unheld, that record races the
// app's own exit, so the quit below waits until main has seen the reader go.
test('a quit after reading stored Motif frames leaves no failure for the next start @serial', async () => {
  test.skip(process.platform === 'win32', 'Windows reads Motif frames through the texture lane, not the reader utility')
  test.setTimeout(120_000)
  const READER = 'WeftCut Motif reader'
  const userDataDir = tmpDir('weftcut-bake-quit-hold-user-')
  let running = await launchApp({ userDataDir, env: { WEFTCUT_MOTIF_CAPTURE: 'bitmap' } })
  try {
    await newProject(running.page, {
      parentFolder: tmpDir('weftcut-bake-quit-hold-project-'), name: 'quit-hold',
      canvas: { width: 480, height: 480, fpsNum: 30, fpsDen: 1 },
    })
    await invokeCmd(running.page, 'app_settings_set', { patch: { prebake_motifs: true } })
    await waitForHook(running.page, 'addMotifLayer')
    const layerId = await running.page.evaluate(() => (window as any).__weftcutTest.addMotifLayer({
      motifId: 'countdown', durationUs: 1_000_000, props: { seconds: 1 },
    })) as string
    const key = await running.page.evaluate(layerId => (window as any).__weftcutTest.cacheKeyForLayer(layerId), layerId) as string
    await expect.poll(async () => (await invokeCmd<MotifBakeSnapshot>(running.page, 'motif_bake_snapshot')).statuses[key]?.phase,
      { timeout: 30_000 }).toBe('ready')
    // Stored frames are read through the reader utility, which starts it.
    await waitForHook(running.page, 'renderMotifSpriteFrames')
    await running.page.evaluate(async () => {
      await (window as any).__weftcutTest.renderMotifSpriteFrames({
        motifId: 'countdown', fpsNum: 30, fpsDen: 1, durationUs: 1_000_000, props: { seconds: 1 },
        times: Array.from({ length: 30 }, (_, i) => ({ tInLayerUs: Math.round(i * 1_000_000 / 30) })),
      })
    })
    expect(await running.app.evaluate(({ app }, reader) => app.getAppMetrics().some(m => m.name === reader), READER),
      'the session read stored frames through the reader utility').toBe(true)
    // Registered after boot, so it runs after the app's own will-quit
    // teardown has stopped the reader. Electron drops a child from the
    // metrics in the same step that would emit its `child-process-gone`, so
    // once the reader is unlisted any record of its end is already written.
    // The bound is liveness only: a reader that never ends must not hang the
    // quit, and Chromium's shutdown ends it without that event.
    await running.app.evaluate(({ app }, { reader, boundMs }) => {
      let held = false
      app.on('will-quit', event => {
        if (held) return
        held = true
        event.preventDefault()
        const deadline = Date.now() + boundMs
        const untilReaderGone = () => {
          if (Date.now() > deadline || !app.getAppMetrics().some(m => m.name === reader)) app.quit()
          else setImmediate(untilReaderGone)
        }
        untilReaderGone()
      })
    }, { reader: READER, boundMs: 10_000 })
    await running.app.close()
    running = await launchApp({ userDataDir, env: { WEFTCUT_MOTIF_CAPTURE: 'bitmap' } })
    await expectCleanPreviousSession(running.page, userDataDir)
  } finally { await running.app.close() }
})

for (const mode of ['native', 'bitmap', 'readback-failure', 'warm-cache'] as const) {
  test(`Motif bake persists readable transparent frames (${mode}) @serial`, async () => {
    const needsGpu = mode === 'native' || mode === 'readback-failure'
    test.skip(needsGpu && process.platform !== 'win32', 'D3D11 capture is Windows-only')
    test.setTimeout(120_000)
    const { app, page } = await launchApp({ env: { WEFTCUT_MOTIF_CAPTURE: needsGpu ? 'texture' : 'bitmap' } })
    try {
      if (needsGpu) {
        test.skip(!await supportsMotifSharedTextures(app), 'Chromium cannot share D3D textures; bitmap cases still run')
        const available = await app.evaluate((_electron, addon) => {
          const native = process.getBuiltinModule('module').createRequire(addon)(addon)
          try { const encoder = new native.MotifTextureEncoder(); encoder.close(); return true }
          catch { return false }
        }, addon)
        test.skip(!available, 'No D3D11 hardware device; bitmap cases still run')
      }
      await app.evaluate((_electron, { addon, mode }) => {
        const native = process.getBuiltinModule('module').createRequire(addon)(addon)
        const stats = { native: 0, bitmap: 0 }
        ;(globalThis as any).__motifBakeStats = stats
        const convert = native.motifConvert
        native.motifConvert = (...args: any[]) => {
          if (args[4] === 'frame') stats.bitmap++
          return convert(...args)
        }
        if (native.MotifTextureEncoder) {
          const read = native.MotifTextureEncoder.prototype.read
          native.MotifTextureEncoder.prototype.read = function (...args: any[]) {
            stats.native++
            if (mode === 'readback-failure') return Promise.reject(new Error('injected readback failure'))
            return read.apply(this, args)
          }
        }
      }, { addon, mode })
      await newProject(page, {
        parentFolder: tmpDir('weftcut-bake-'), name: `bake-${mode}`,
        canvas: { width: 480, height: 480, fpsNum: 30, fpsDen: 1 },
      })
      await waitForHook(page, 'prebakeLayerAndWait')
      await invokeCmd(page, 'motif_capture_diagnostics', { reset: true })
      const layerId = await page.evaluate(() => (window as any).__weftcutTest.addMotifLayer({
        motifId: 'countdown', durationUs: 1_000_000, props: { seconds: 1 },
      })) as string
      await expect.poll(() => page.evaluate(async () => {
        try { await (window as any).__weftcutTest.weftcutSampleComposite(240, 240); return true }
        catch (error) { return String(error) }
      }), { timeout: 15_000, intervals: [25] }).toBe(true)
      let warmedStored = 0
      if (mode === 'warm-cache') {
        await page.evaluate(async () => {
          await (window as any).__weftcutTest.renderMotifSpriteFrames({
            motifId: 'countdown', fpsNum: 30, fpsDen: 1, durationUs: 1_000_000, props: { seconds: 1 },
            times: Array.from({ length: 30 }, (_, i) => ({ tInLayerUs: Math.round(i * 1_000_000 / 30) })),
          })
        })
        const key = await page.evaluate(id => (window as any).__weftcutTest.cacheKeyForLayer(id), layerId) as string
        const warmedDir = path.join(await invokeCmd<string>(page, 'workspace_dir'), 'Cache', 'raster', hashCacheKey(key))
        const storedCount = async () => (await fs.readdir(warmedDir).catch(() => [] as string[])).filter(f => f.endsWith('.wfrm')).length
        // A live write lands after the frame is displayed, so the count is
        // polled until warming has stored something to skip.
        await expect.poll(storedCount, { timeout: 15_000 }).toBeGreaterThan(0)
        warmedStored = await storedCount()
      }
      const beforeBake = capturesFor(await invokeCmd<CaptureDiagnostics>(page, 'motif_capture_diagnostics'), 'countdown')
      const baked = await page.evaluate(async layerId => {
        const hook = (window as any).__weftcutTest
        return hook.prebakeLayerAndWait({ layerId, expectedFrames: 30 })
      }, layerId) as { hashDir: string; frameCount: number }
      const files = await fs.readdir(baked.hashDir)
      expect(files.filter(f => f.endsWith('.wfrm'))).toHaveLength(30)
      expect(files.some(f => f.endsWith('.png'))).toBe(false)
      const decoded = await app.evaluate(async (_electron, { addon, file }) => {
        const native = process.getBuiltinModule('module').createRequire(addon)(addon)
        const reader = new native.MotifFrameFileReader()
        const { width, height, rgba } = await reader.read(file, 1).finally(() => reader.close())
        let clear = 0, visible = 0, partial = 0
        for (let i = 3; i < rgba.length; i += 4) {
          if (rgba[i] === 0) clear++
          else { visible++; if (rgba[i] < 255) partial++ }
        }
        return { width, height, clear, visible, partial, stats: (globalThis as any).__motifBakeStats }
      }, { addon, file: path.join(baked.hashDir, '0.wfrm') })
      expect(decoded).toMatchObject({ width: 480, height: 480 })
      expect(decoded.clear).toBeGreaterThan(100_000)
      expect(decoded.visible).toBeGreaterThan(100)
      expect(decoded.partial).toBeGreaterThan(0)
      if (mode === 'native') {
        expect(decoded.stats.native).toBeGreaterThan(0)
        expect(decoded.stats.native + decoded.stats.bitmap).toBe(30)
      } else {
        // A failed readback moves the session to bitmaps, its own frame too.
        expect(decoded.stats.native).toBe(mode === 'readback-failure' ? 1 : 0)
        expect(decoded.stats.bitmap).toBe(30)
      }
      if (mode === 'warm-cache') {
        // Warming stored its frames, so the bake captures only those it skipped.
        // Renderer L0 is display-owned: nothing crosses back from it. A bound,
        // not an equality: a warming write that lands after the count is not
        // captured again either (ADR 0160: a request after the lease waits for
        // the write).
        const backgroundCaptures = capturesFor(await invokeCmd<CaptureDiagnostics>(page, 'motif_capture_diagnostics'), 'countdown') - beforeBake
        expect(backgroundCaptures).toBeLessThanOrEqual(30 - warmedStored)
      }
      console.log(`[motif-bake:${mode}] ${JSON.stringify(decoded.stats)}`)
    } finally { await app.close() }
  })
}

// Integer-aligned translucent rectangles and no text: the GPU rasterises this the same
// way in every project and launch, so a pixel test of the pipeline can demand equality.
// Anti-aliased content cannot: another launch may put one edge pixel a level away.
const RASTER_STABLE_MOTIF = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden"><script>
  const cells = Array.from({ length: 12 }, (_, i) => {
    const cell = document.createElement('div');
    cell.style.cssText = 'position:absolute;width:32px;height:32px;background:rgba(' + (20 + i * 20) + ',' + (240 - i * 15) + ',90,' + ((i + 1) / 13).toFixed(3) + ')';
    document.body.appendChild(cell);
    return cell;
  });
  motif.define({ frame(t) {
    const frame = Math.round(t * 30);
    cells.forEach((cell, i) => {
      cell.style.left = ((i * 37 + frame * 7) % 448) + 'px';
      cell.style.top = ((i * 53 + frame * 3) % 448) + 'px';
    });
  }});
</script></body></html>`

test('A live capture stores the same pixels a bake stores at its address, and coverage learns of it @serial', async () => {
  test.setTimeout(180_000)
  const { app, page } = await launchApp()
  const differingBytes = (a: string, b: string) => app.evaluate(async (_electron, { addon, a, b }) => {
    const native = process.getBuiltinModule('module').createRequire(addon)(addon)
    const reader = new native.MotifFrameFileReader()
    const [left, right] = await Promise.all([reader.read(a, 1), reader.read(b, 1)]).finally(() => reader.close())
    let differing = 0
    for (let i = 0; i < left.rgba.length; i++) if (left.rgba[i] !== right.rgba[i]) differing++
    return differing
  }, { addon, a, b })
  // Made in each project from the same files: the same id and revision, and
  // so the same cache address in both.
  const stableLayer = async () => {
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: false } })
    const motifId = await createMotif(page, {
      name: 'Raster stable', version: 1, size: [480, 480], default_duration_s: 1, props_schema: {},
    }, RASTER_STABLE_MOTIF)
    return await page.evaluate(motifId => (window as any).__weftcutTest.addMotifLayer({ motifId, durationUs: 1_000_000 }), motifId) as string
  }
  const rasterDir = async (key: string) => path.join(await invokeCmd<string>(page, 'workspace_dir'), 'Cache', 'raster', hashCacheKey(key))
  const previewMounted = () => expect.poll(() => page.evaluate(async () => {
    try { await (window as any).__weftcutTest.weftcutSampleComposite(240, 240); return true }
    catch (error) { return String(error) }
  }), { timeout: 30_000, intervals: [25] }).toBe(true)
  try {
    const canvas = { width: 480, height: 480, fpsNum: 30, fpsDen: 1 }
    // Live first: both projects share one cache key, and memory already holding the
    // frames would leave playback in a second project nothing to capture.
    await newProject(page, { parentFolder: tmpDir('weftcut-live-preview-'), name: 'Live', canvas })
    const key = await page.evaluate(id => (window as any).__weftcutTest.cacheKeyForLayer(id), await stableLayer()) as string
    const liveDir = await rasterDir(key)
    // The real preview path: playback captures the layer's own frames at its own address.
    // A live write can be skipped, so no single frame can be waited for.
    await page.evaluate(() => (window as any).__weftcutTest.transportPlay())
    const stored = () => fs.readdir(liveDir).then(files => files.filter(f => f.endsWith('.wfrm')), () => [] as string[])
    await expect.poll(async () => (await stored()).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(5)
    await page.evaluate(() => (window as any).__weftcutTest.transportPause())
    const files = await stored()
    await expect.poll(async () => (await invokeCmd<MotifBakeSnapshot>(page, 'motif_bake_snapshot')).coverage[key]?.length ?? 0,
      { timeout: 15_000 }).toBeGreaterThanOrEqual(files.length)

    await newProject(page, { parentFolder: tmpDir('weftcut-live-baked-'), name: 'Baked', canvas })
    await waitForHook(page, 'prebakeLayerAndWait')
    const bakedLayer = await stableLayer()
    expect(await page.evaluate(id => (window as any).__weftcutTest.cacheKeyForLayer(id), bakedLayer)).toBe(key)
    // Preparation accepts a layer once its preview is mounted.
    await previewMounted()
    // This preview warms frames too; only what the bake itself wrote is a bake.
    const bakedDir = await rasterDir(key)
    const warmed = new Set(await fs.readdir(bakedDir).catch(() => [] as string[]))
    await page.evaluate(async layerId => (window as any).__weftcutTest.prebakeLayerAndWait({ layerId, expectedFrames: 30 }), bakedLayer)
    const compared = files.filter(file => !warmed.has(file))
    expect(compared.length, 'every live frame was also stored by the second preview, so none is compared with a bake').toBeGreaterThan(0)
    for (const file of compared) expect(await differingBytes(path.join(liveDir, file), path.join(bakedDir, file)), file).toBe(0)
    // Equality would mean nothing if every frame were the same picture.
    expect(await differingBytes(path.join(bakedDir, '0.wfrm'), path.join(bakedDir, '1.wfrm'))).toBeGreaterThan(1000)
    console.log(`[motif-live] ${compared.length} of ${files.length} live frames equal a bake`)
  } finally { await app.close() }
})

test('Motif background work survives renderer reload and reuses pages across multiple contents @serial', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp({ env: { WEFTCUT_MOTIF_CAPTURE: 'bitmap' } })
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-bake-many-'), name: 'Many contents',
      canvas: { width: 64, height: 64, fpsNum: 30, fpsDen: 1 },
    })
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: false } })
    const layers: { layerId: string; motifId: string; cacheKey: string }[] = []
    for (let i = 0; i < 4; i++) {
      const motifId = await createMotif(page, {
        name: `Affinity ${i}`, version: 1,
        size: [64, 64], default_duration_s: 2, props_schema: {},
      }, `<!doctype html><html><body style="margin:0"><script>
        motif.define({ frame(t) { document.body.style.background = 'rgb(${40 + i * 40},' + Math.floor(t * 60) + ',180)'; }});
      </script></body></html>`)
      const layerId = await page.evaluate(motifId => (window as any).__weftcutTest.addMotifLayer({ motifId, durationUs: 2_000_000 }), motifId) as string
      const cacheKey = await page.evaluate(layerId => (window as any).__weftcutTest.cacheKeyForLayer(layerId), layerId) as string
      layers.push({ layerId, motifId, cacheKey })
    }
    // Clear only measurements. Automatic demand survives renderer
    // reconstruction. The preview may already have stored frames while the
    // layers were added; the bake reuses those instead of capturing them.
    await invokeCmd(page, 'motif_capture_diagnostics', { reset: true })
    const raster = path.join(await invokeCmd<string>(page, 'workspace_dir'), 'Cache', 'raster')
    let stored = 0
    for (const layer of layers) {
      const dir = path.join(raster, hashCacheKey(layer.cacheKey))
      stored += (await fs.readdir(dir).catch(() => [] as string[])).filter(name => name.endsWith('.wfrm')).length
    }
    // The second half of every clip waits at its encode until the renderer is
    // back, so the reload finds every bake unfinished however fast the machine.
    // A frame's green is twice its index.
    await app.evaluate((_electron, addon) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const original = native.motifConvert
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      ;(globalThis as any).__reloadBakeGate = { release: () => { native.motifConvert = original; release() } }
      native.motifConvert = async (...args: any[]) => {
        const [pixels, width, height, , to] = args
        const green = pixels[(Math.floor(height / 2) * width + Math.floor(width / 2)) * 4 + 1]
        if (to === 'frame' && green >= 60) await gate
        return original(...args)
      }
    }, addon)
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: true } })
    const readSnapshot = () => invokeCmd<MotifBakeSnapshot>(page, 'motif_bake_snapshot')
    await expect.poll(async () => {
      const snapshot = await readSnapshot()
      return layers.some(layer => (snapshot.statuses[layer.cacheKey]?.done ?? 0) > 0)
    }, { timeout: 20_000 }).toBe(true)
    const beforeReload = await readSnapshot()
    expect(layers.some(layer => beforeReload.statuses[layer.cacheKey]?.phase !== 'ready')).toBe(true)
    await page.reload()
    await waitForHook(page, 'prebakeLayerAndWait')
    await app.evaluate(() => (globalThis as any).__reloadBakeGate.release())
    await expect.poll(async () => {
      const snapshot = await readSnapshot()
      return layers.every(layer => snapshot.statuses[layer.cacheKey]?.phase === 'ready' && snapshot.statuses[layer.cacheKey]?.done === 60)
    }, { timeout: 90_000 }).toBe(true)
    const completed = await readSnapshot()
    expect(completed.generation).toBe(beforeReload.generation)
    const stats = await invokeCmd<CaptureDiagnostics>(page, 'motif_capture_diagnostics')
    const selected = stats.lanes.filter(lane => layers.some(layer => layer.motifId === lane.motifId))
    const captures = selected.reduce((n, lane) => n + lane.captures, 0)
    const pageLoads = selected.reduce((n, lane) => n + lane.pageLoads, 0)
    // A frame stored just before the reset may still have been on its way to disk.
    expect(captures).toBeGreaterThanOrEqual(240 - stored - layers.length)
    // A frame-round-robin implementation reloads almost every capture. A
    // bounded content slice must retain meaningful affinity on any hardware.
    expect(pageLoads).toBeLessThan(captures * .75)
    await testInfo.attach('motif-background-affinity.json', {
      body: JSON.stringify({ beforeReload, completed, diagnostics: stats }), contentType: 'application/json',
    })
  } finally {
    await app.evaluate(() => (globalThis as any).__reloadBakeGate?.release()).catch(() => {})
    await app.close()
  }
})

test('Motif background preparation resumes automatically after a failed workspace switch in the same generation @serial', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp({ env: { WEFTCUT_MOTIF_CAPTURE: 'bitmap' } })
  try {
    await newProject(page, {
      parentFolder: tmpDir('weftcut-bake-failed-open-'), name: 'Preparation recovery',
      canvas: { width: 64, height: 64, fpsNum: 30, fpsDen: 1 },
    })
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: false } })
    const motifId = await createMotif(page, {
      name: 'Workspace recovery probe', version: 1,
      size: [64, 64], default_duration_s: 2, props_schema: {},
    }, `<!doctype html><html><body style="margin:0"><script>
      motif.define({ frame(t) { document.body.style.background = 'rgb(70,' + Math.floor(t * 60) + ',160)'; }});
    </script></body></html>`)
    await waitForHook(page, 'addMotifLayer')
    const layerId = await page.evaluate(motifId => (window as any).__weftcutTest.addMotifLayer({
      motifId, durationUs: 2_000_000,
    }), motifId) as string
    const cacheKey = await page.evaluate(layerId => (window as any).__weftcutTest.cacheKeyForLayer(layerId), layerId) as string
    const workspace = await invokeCmd<string>(page, 'workspace_dir')

    // Hold one actual encode after three frames have persisted. The workspace
    // transition is therefore guaranteed to interrupt unfinished main-owned
    // preparation even on fast hardware; no production scheduling is mocked.
    await app.evaluate((_electron, addon) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const original = native.motifConvert
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const state = { calls: 0, held: false, release: () => { native.motifConvert = original; release() } }
      ;(globalThis as any).__failedOpenBakeGate = state
      native.motifConvert = async (...args: any[]) => {
        if (args[4] === 'frame' && ++state.calls === 4) { state.held = true; await gate }
        return original(...args)
      }
    }, addon)
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: true } })
    await expect.poll(() => app.evaluate(() => (globalThis as any).__failedOpenBakeGate.held), { timeout: 30_000 }).toBe(true)
    const readSnapshot = () => invokeCmd<MotifBakeSnapshot>(page, 'motif_bake_snapshot')
    const before = await readSnapshot()
    expect(before.statuses[cacheKey]?.done).toBeGreaterThan(0)
    expect(before.statuses[cacheKey]?.done).toBeLessThan(60)
    expect(before.statuses[cacheKey]?.phase).not.toBe('ready')

    const missing = path.join(tmpDir('weftcut-missing-project-'), 'does-not-exist')
    await expect(invokeCmd(page, 'project_open', { path: missing })).rejects.toThrow(/ProjectFolderMissing/)
    expect(await invokeCmd<string>(page, 'workspace_dir')).toBe(workspace)
    const session = await invokeCmd<{ generation: number }>(page, 'motif_bake_session')
    expect(session.generation).toBe(before.generation)
    await app.evaluate(() => (globalThis as any).__failedOpenBakeGate.release())

    // Only observe from here: no project edit, preview seek, settings toggle,
    // reload or second manual pre-bake may restart preparation for this test.
    await expect.poll(async () => {
      const snapshot = await readSnapshot()
      return snapshot.statuses[cacheKey]?.phase === 'ready' && snapshot.statuses[cacheKey]?.done === 60
    }, { timeout: 60_000 }).toBe(true)
    const completed = await readSnapshot()
    expect(completed.generation).toBe(before.generation)
    expect(completed.coverage[cacheKey]).toHaveLength(60)
    await testInfo.attach('motif-failed-workspace-recovery.json', {
      body: JSON.stringify({ before, session, completed }), contentType: 'application/json',
    })
  } finally {
    await app.evaluate(() => (globalThis as any).__failedOpenBakeGate?.release()).catch(() => {})
    await app.close()
  }
})
