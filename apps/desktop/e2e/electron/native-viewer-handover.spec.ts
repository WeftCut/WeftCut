import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { previewDecoderMiB } from '../../src/main/previewGpuBudget'
import type { AppSettings, AppSettingsPatch } from '../../src/shared/app-settings'
import { slowReasons, type ViewRevision } from '../../src/shared/nativeViewer'
import { MIB, PERFORMANCE_FIELDS } from '../../src/shared/performance-settings'
import { PERFORMANCE_BUDGET_FIELDS } from '../../src/shared/performance-budgets'
import { RESOURCE_MEMORY_RANGE, WORK_FRACTION, type ResourceHolder } from '../../src/shared/resource-policy'
import { importAndPlaceMedia, invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { expectedDelivery, interiorTolerance, refusedEffect, waitForEngine, waitForPixi, waitForProject } from './helpers/nativeViewer'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const pixiShared = process.platform === 'win32'
const width = 3840
const height = 2160
// Keep Pixi's two shared surfaces and the small composition live. With zero
// shared sessions the engine needs the UHD planes pool even on D3D11.
const smallPoolMiB = 80
type Budget = {
  preview: { sessions: { used: number }, codedPixelArea: { used: number } }
  buffers: { preview_bytes: number }
  reservedMiB: number
  holders: ResourceHolder[]
}
type Journal = Budget & {
  delivery: string
  lastRequest?: { session: string, sequence: number }
  events: (ViewRevision & Partial<Budget> & {
    kind: string, cause?: string, reason?: string | { admissionDenied?: string }, scope?: ViewRevision
    asked?: number, held?: number, limit?: number, editor?: number, blocked?: boolean
    lanes?: string[], degrade?: { bounds: string[] }
  })[]
}

async function inspect(app: ElectronApplication): Promise<Journal> {
  return JSON.parse(await app.evaluate(({ app }) =>
    (app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection()))
}

// An import leaves editor jobs running for a moment. A job holds threads,
// a decoder holds memory only, so a thread-free editor claim is decoders
// and their buffers alone.
async function settled(app: ElectronApplication) {
  let journal!: Journal
  await expect.poll(async () => {
    journal = await inspect(app)
    return journal.holders.every(h => h.kind !== 'editor' || h.threads === 0)
  }, { timeout }).toBe(true)
  return journal
}

async function engineBudget(app: ElectronApplication) {
  const engine = await settled(app)
  expect(engine.delivery).toBe(expectedDelivery(mode))
  const shared = expectedDelivery(mode) === 'shared-d3d11'
  expect(engine.preview.sessions.used).toBe(Number(shared))
  expect(engine.preview.codedPixelArea.used).toBe(shared ? width * height : 0)
  expect(engine.buffers.preview_bytes).toBeGreaterThan(0)
  return engine
}

function editor(holders: ResourceHolder[]) {
  return holders.filter(h => h.kind === 'editor').reduce((sum, h) => sum + h.mib, 0)
}

async function memoryTarget(page: Page, engine: Budget, pixi: Budget, decoder: number) {
  // Background claims can drain. Count only the editor toward the bound
  // that must deny overlap, and all live claims toward each solo admission.
  const combined = editor(engine.holders) + decoder
  const target = Math.min(RESOURCE_MEMORY_RANGE.max, Math.ceil(combined / WORK_FRACTION) - 1)
  const work = Math.floor(target * WORK_FRACTION)
  const status = await page.evaluate(() => window.api.resources.status())
  const solo = Math.max(engine.reservedMiB, pixi.reservedMiB)
  test.skip(target < RESOURCE_MEMORY_RANGE.min || work < solo || work >= combined || editor(pixi.holders) < decoder,
    `Cannot isolate decoder overlap. Solo minimum ${solo} MiB, combined ${combined} MiB, work ${work} MiB, Pixi holders ${JSON.stringify(pixi.holders)}`)
  test.skip(status.pressure !== 'normal' || (status.memory_mib ?? 0) > target,
    `Decoder overlap requires at most ${target} MiB, process tree uses ${status.memory_mib} MiB under ${status.pressure} pressure`)
  return target
}

async function monitor(page: Page) {
  return page.evaluateHandle(async () => {
    const api = window.__weftcutTest!
    let frame: number
    let empty = false
    let resumed = false
    let changed = false
    let frozen: number | undefined
    let firstPicture: number[] | undefined
    async function pixel() {
      const { r, g, b, a } = await api.weftcutSampleComposite(80, 90)
      if (a !== 255) empty = true
      return [r, g, b, a]
    }
    let before = await pixel()
    async function sample() {
      const s = api.nativeVideoScreen!()
      if (!s || !api.previewResourceProbe()) {
        frame = requestAnimationFrame(sample)
        return
      }
      const rgba = await pixel()
      if (s.owner === 'pixi') before = rgba
      if (s.owner === 'engine') firstPicture ??= rgba
      if (s.owner === 'yielded') {
        frozen ??= s.ownerCompositeCount
        if (s.ownerCompositeCount !== frozen || api.activeClipProbe()) resumed = true
        if (rgba.some((value, i) => value !== before[i])) changed = true
      }
      frame = requestAnimationFrame(sample)
    }
    await sample()
    return async () => {
      cancelAnimationFrame(frame)
      const final = await pixel()
      return { empty, resumed, changed, frozen, before, picture: firstPicture ?? final }
    }
  })
}

test('Pixi yields only while paused and keeps the picture when yielding cannot help @serial', async () => {
  test.setTimeout(600_000)
  const parentFolder = tmpDir('viewer-handover-')
  const mediaAbsPath = join(parentFolder, 'blue.mp4')
  // Two solid interiors keep the sample stable under scaling and distinct after a flip.
  execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    `color=c=blue:size=${width}x${height}:rate=10:duration=20`, '-vf', 'lutyuv=y=32:u=240:v=118,drawbox=x=iw/2:y=0:w=iw/2:h=ih:color=white:t=fill',
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-g', '10',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', mediaAbsPath])

  const { app, page } = await launchApp()
  const settings = (patch: AppSettingsPatch) => invokeCmd<AppSettings>(page, 'app_settings_set', { patch })
  const screen = () => page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!)
  const gpu = () => page.evaluate(() => window.__weftcutTest!.previewGpuBudget())
  const generous = { resource_policy: { memory_mib: RESOURCE_MEMORY_RANGE.max },
    performance_policy: { decoder_limit: null, gpu_buffer_mib: PERFORMANCE_BUDGET_FIELDS.gpu_buffer_mib.max } }
  let original: AppSettings | undefined
  try {
    await waitForHook(page, 'nativeVideoScreen')
    original = await invokeCmd<AppSettings>(page, 'app_settings_get')
    await settings({ build_quick_proxies_on_import: false, ...generous,
      performance_policy: { ...generous.performance_policy, ...(pixiShared && { buffer_frames: 2 }) } })
    const name = 'HandOver'
    await newProject(page, { parentFolder, name, canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 } })
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath }, { timeout })
    const projectId = await page.evaluate(() => window.__weftcutTest!.projectStoreSummary()!.project_id)
    await waitForProject(page, projectId, timeout)
    await waitForEngine(page, timeout)
    const engine = await engineBudget(app)
    const shared = expectedDelivery(mode) === 'shared-d3d11'
    expect((await screen()).picture?.delivery).toBe(expectedDelivery(mode))
    const decoder = Math.ceil(pixiShared ? previewDecoderMiB(width * height, 'shared')
      : await page.evaluate(path => window.api.resources.estimateDecoder(path), mediaAbsPath))
    const warm = () => invokeCmd<string>(page, 'add_effect', { layerId, kind: refusedEffect })
    const flip = (flip_h: boolean) => invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', flip_h } })
    let effectId = await warm()
    await waitForPixi(page, layerId, 'refused', timeout)
    await invokeCmd(page, 'project_save')
    await invokeCmd(page, 'project_close')
    await invokeCmd(page, 'project_open', { path: join(parentFolder, name) })
    await waitForProject(page, projectId, timeout)
    for (const scenario of ['paused', 'playing', 'too small', 'recovered'] as const) {
      if (scenario !== 'paused') effectId = await warm()
      await waitForPixi(page, layerId, 'refused', timeout)
      const fails = scenario === 'too small'
      const active = await page.evaluate(id => window.__weftcutTest!.activeClipProbe(id)!, layerId)
      const held = await settled(app)
      if (pixiShared) {
        expect(active.hwLane).toBe('d3d11va')
        expect((await gpu()).slotVram.usedBytes).toBeGreaterThan(0)
        expect(held.preview.sessions.used).toBe(1)
      } else {
        expect(['native-gpu', 'sw']).toContain(active.sourceKind)
        expect(held.preview.sessions.used).toBe(0)
      }
      const memory_mib = shared || fails ? RESOURCE_MEMORY_RANGE.max : await memoryTarget(page, engine, held, decoder)
      const decoder_limit = shared ? Number(!fails) : null
      const gpu_buffer_mib = fails ? smallPoolMiB : generous.performance_policy.gpu_buffer_mib
      await settings({ resource_policy: { memory_mib }, performance_policy: { decoder_limit, gpu_buffer_mib } })
      const before = await screen()
      if (scenario === 'playing') {
        await page.evaluate(() => window.__weftcutTest!.transportPlay())
        await page.waitForFunction(() => window.__weftcutTest!.previewResourceProbe()?.playing, undefined, { timeout })
      } else expect(await page.evaluate(() => window.__weftcutTest!.previewResourceProbe()!.playing)).toBe(false)
      const samples = await monitor(page)
      await invokeCmd(page, 'remove_effect', { layerId, effectId })
      if (scenario === 'playing') {
        await waitForPixi(page, layerId, 'denied', timeout)
        const denied = await screen()
        await page.waitForFunction(count => {
          const probe = window.__weftcutTest!.previewResourceProbe()
          return probe?.playing && probe.ownerCompositeCount > count
        }, denied.ownerCompositeCount, { timeout })
        expect((await screen()).yields).toBe(before.yields)
        await page.evaluate(() => window.__weftcutTest!.transportPause())
      }
      if (fails) await waitForPixi(page, layerId, 'denied', timeout)
      else await page.waitForFunction(taken => {
        const s = window.__weftcutTest!.nativeVideoScreen!()
        return s?.owner === 'engine' && s.taken > taken
      }, before.taken, { timeout })
      const after = await screen()
      const observed = await samples.evaluate(stop => stop())
      await samples.dispose()
      expect(observed).toMatchObject({ empty: false, resumed: false, changed: false })
      expect(after.yields).toBe(before.yields + Number(!fails))
      const { events } = await inspect(app)
      const last = events.findLast(e => e.kind === (fails ? 'denied' : 'serving'))!
      const attempts = events.filter(e => e.view === last.view && e.revision === last.revision)
      const report = events.findLast(e => e.kind === 'yielded' && e.scope?.view === last.view && e.scope.revision === last.revision)
      const denied = attempts.findIndex(e => e.kind === 'denied')
      const admissionDenied = fails ? 'bytes' : shared ? 'sessions' : 'resource'
      expect(attempts[denied]?.reason).toMatchObject({ admissionDenied })
      const retry = attempts.slice(denied + 1).map(e => e.kind)
      const plans = events.filter(e => e.kind === 'Planned' && e.scope?.view === last.view && e.scope.revision === last.revision)
      console.log(scenario, { admissionDenied, yielded: !!report, retry, lanes: plans.map(e => e.lanes) })
      if (!fails) {
        expect(attempts.some(e => e.degrade)).toBe(false)
        if (shared) expect(plans.map(e => e.lanes)).toEqual(plans.map(() => ['d3d11va']))
        expect(retry).toContain('staged')
        expect(retry.indexOf('serving')).toBeGreaterThan(retry.indexOf('staged'))
        expect(report).toBeDefined()
        if (pixiShared) expect(report!.preview!.sessions.used).toBe(0)
        else expect(editor(held.holders) - editor(report!.holders!)).toBeGreaterThanOrEqual(decoder)
        expect(after.picture).toMatchObject({ view: last.view, revision: last.revision })
        expect(observed.frozen).toBe(after.ownerCompositeCount)
        // Against Pixi's own picture of the frame, not a colour computed
        // outside the app: the two paths must agree whatever the file says.
        const drift = observed.picture.map((value, i) => Math.abs(value - observed.before[i]))
        expect(Math.max(...drift)).toBeLessThanOrEqual(interiorTolerance)
        expect((await gpu()).slotVram.usedBytes).toBe(0)
        if (scenario === 'paused') await pageParks(app, page, layerId, settings, flip)
        continue
      }
      expect(report).toBeUndefined()
      if (shared) expect(plans.at(-1)?.lanes).toEqual(['sw'])
      const skipped = events.findLast(e => e.kind === 'offerSkipped' && e.scope?.view === last.view && e.scope.revision === last.revision)!
      expect(skipped).toMatchObject({ reason: admissionDenied, blocked: false, limit: smallPoolMiB * MIB })
      expect(skipped.asked!).toBeGreaterThan(skipped.limit!)
      expect(skipped.asked!).toBeGreaterThan(skipped.limit! - (skipped.held! - skipped.editor!))
      const liveBeforeEdit = held.lastRequest!
      await flip(true)
      await expect.poll(async () => (await inspect(app)).events.some(e =>
        e.kind === 'denied' && e.view === last.view && BigInt(e.revision) > BigInt(last.revision)), { timeout }).toBe(true)
      const target = 10_000_000
      await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), target)
      await page.waitForFunction(({ count, target }) => {
        const api = window.__weftcutTest!
        return (api.previewResourceProbe()?.ownerCompositeCount ?? 0) > count && api.activeClipProbe()?.boundFramePtsUs === target
      }, { count: after.ownerCompositeCount, target }, { timeout })
      const live = (await inspect(app)).lastRequest!
      expect(live.sequence).toBeGreaterThan(liveBeforeEdit.sequence)
      expect(live.session).toBe(liveBeforeEdit.session)
      expect(await screen()).toMatchObject({ owner: 'pixi', yields: after.yields })
      await settings(generous)
      await flip(false)
      await waitForEngine(page, timeout)
    }

    await test.step('a ledger release serves the denied revision without an edit', async () => {
      await settings({ ...generous, performance_policy: { ...generous.performance_policy,
        decoder_limit: PERFORMANCE_FIELDS.preview_gpu_sessions.max } })
      await page.evaluate(() => window.__weftcutTest!.transportSeekUs(0))
      const effect = await warm()
      await waitForPixi(page, layerId, 'refused', timeout)
      await page.evaluate(() => window.__weftcutTest!.transportPlay())
      await page.waitForFunction(() => window.__weftcutTest!.previewResourceProbe()?.playing, undefined, { timeout })
      const work = Math.floor(generous.resource_policy.memory_mib * WORK_FRACTION)
      const id = 'viewer-memory'
      const memoryMiB = work - (await settled(app)).reservedMiB
      await page.evaluate(request => window.api.resources.acquire(request), { id, memoryMiB, threads: 0 })
      let denied: Journal['events'][number]
      try {
        await invokeCmd(page, 'remove_effect', { layerId, effectId: effect })
        await waitForPixi(page, layerId, 'denied', timeout)
        denied = (await inspect(app)).events.findLast(e => e.kind === 'denied')!
        expect(denied.reason).toEqual({ admissionDenied: 'resource' })
      } finally {
        await page.evaluate(id => window.api.resources.release(id), id)
      }
      const { view, revision } = denied
      const same = (e: ViewRevision) => e.view === view && e.revision === revision
      // Two software decoders can miss the first-picture deadline during play.
      await expect.poll(async () => {
        const s = await screen()
        if (s?.owner === 'engine' && s.picture && same(s.picture)) return true
        if (s?.owner !== 'pixi') return false
        return (await inspect(app)).events.some(e =>
          e.kind === 'parked' && same(e) && slowReasons.some(reason => reason === e.reason))
      }, { timeout }).toBe(true)
      await page.evaluate(() => window.__weftcutTest!.transportPause())
      const { events } = await inspect(app)
      const start = events.findLastIndex(e => e.kind === 'denied' && same(e))
      expect(start).toBeGreaterThanOrEqual(0)
      const retry = events.slice(start + 1).filter(e => e.kind === 'wake' || e.kind === 'staged' || e.kind === 'serving')
      expect(retry.slice(0, 3)).toMatchObject([
        { kind: 'wake', cause: 'ledger' },
        { kind: 'staged', view, revision },
        { kind: 'serving', view, revision },
      ])
    })
  } finally {
    try {
      if (original) await settings({ decode_engine: original.decode_engine,
        build_quick_proxies_on_import: original.build_quick_proxies_on_import,
        performance_policy: { decoder_limit: original.performance_policy?.decoder_limit ?? null,
          buffer_frames: original.performance_policy?.buffer_frames ?? null,
          gpu_buffer_mib: original.performance_policy?.gpu_buffer_mib ?? null },
        resource_policy: { memory_mib: original.resource_policy?.memory_mib ?? null } })
    } finally { await app.close() }
  }
})

async function pageParks(app: ElectronApplication, page: Page, layerId: string,
  settings: (patch: AppSettingsPatch) => Promise<AppSettings>, flip: (value: boolean) => Promise<unknown>) {
  const screen = () => page.evaluate(() => window.__weftcutTest!.nativeVideoScreen!()!)
  const pixel = () => page.evaluate(async () => {
    const api = window.__weftcutTest!
    if (!api.previewResourceProbe()) return null
    const { r, g, b, a } = await api.weftcutSampleComposite(80, 90)
    return [r, g, b, a]
  })
  const distance = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
  const crop = page.locator('[data-quick-action="editCrop"]')
  for (const entry of ['decode', 'crop', 'playing'] as const) {
    // The crop command pauses transport. Change the decoder preference for the moving handover.
    const playing = entry === 'playing'
    const reason = entry === 'crop' ? 'crop' : 'decode'
    if (entry === 'crop') await page.evaluate(id => window.__weftcutTest!.revealLayer({ layerId: id }), layerId)
    await waitForEngine(page, timeout)
    const before = await screen()
    const engine = await engineBudget(app)
    const original = (await pixel())!
    const samples = await monitor(page)
    if (playing) {
      await page.evaluate(() => window.__weftcutTest!.transportPlay())
      await page.waitForFunction(() => window.__weftcutTest!.previewResourceProbe()?.playing, undefined, { timeout })
    }
    if (entry === 'crop') await crop.click()
    else await settings({ decode_engine: 'ffmpeg' })
    await waitForPixi(page, layerId, reason, timeout)
    const pixi = await screen()
    expect(pixi).toMatchObject({ owner: 'pixi', reason, waitingForClear: false })
    if (!playing) expect(pixi).toMatchObject({ waits: before.waits + 1, reports: before.reports + 1 })
    const { view, revision } = before.picture!
    // Slow playback can give back before the setting changes. Pixi can then
    // bind before the engine's last credit returns and the journal records it.
    let parked!: Journal['events'][number]
    await expect.poll(async () => {
      parked = (await inspect(app)).events.findLast(e => e.kind === 'parked' && e.view === view && e.revision === revision)!
      return parked
    }, { timeout }).toBeDefined()
    expect(playing ? [reason, ...slowReasons] : [reason]).toContain(parked.reason)
    expect(parked.preview!.sessions.used).toBe(0)
    if (parked.reason === reason) {
      if (pixiShared) {
        expect(await page.evaluate(id => window.__weftcutTest!.activeClipProbe(id)?.hwLane, layerId)).toBe('d3d11va')
      }
      if (expectedDelivery(mode) !== 'shared-d3d11') {
        const charge = Math.ceil(previewDecoderMiB(width * height, 'copy'))
        expect(editor(engine.holders) - editor(parked.holders!)).toBeGreaterThanOrEqual(charge)
      }
    }
    if (playing) {
      // The pixel reader forces a composite. Stop it before counting playback's own work.
      expect((await samples.evaluate(stop => stop())).empty).toBe(false)
      const count = (await screen()).ownerCompositeCount
      await page.waitForFunction(count => {
        const api = window.__weftcutTest!
        const probe = api.previewResourceProbe()
        return probe?.playing && probe.ownerCompositeCount > count && api.nativeVideoScreen!()?.owner === 'pixi'
      }, count, { timeout })
      await page.evaluate(() => window.__weftcutTest!.transportPause())
    } else {
      await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', flip_v: entry === 'decode' } })
      await flip(entry === 'decode')
      await expect.poll(async () => {
        const rgba = await pixel()
        return rgba?.[3] === 255 && distance(rgba, original) > interiorTolerance
      }, { timeout }).toBe(true)
    }
    const reference = (await pixel())!
    if (entry === 'crop') await crop.click()
    else await settings({ decode_engine: 'auto' })
    await waitForEngine(page, timeout)
    const after = await screen()
    if (!playing) expect((await samples.evaluate(stop => stop())).empty).toBe(false)
    await samples.dispose()
    if (!playing) expect(after.reports).toBe(before.reports + 2)
    expect(after.picture!.view).toBe(view)
    expect(BigInt(after.picture!.revision)).toBeGreaterThan(BigInt(revision))
    expect(BigInt(after.picture!.epoch)).toBeGreaterThan(BigInt(before.picture!.epoch))
    expect(distance((await pixel())!, reference)).toBeLessThanOrEqual(interiorTolerance)
    const { events } = await inspect(app)
    const start = events.findLastIndex(e => e.kind === 'parked' && e.view === view && e.revision === revision)
    const resume = events.findLastIndex(e => e.kind === 'resumed' && e.view === view && e.revision === after.picture!.revision)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(resume).toBeGreaterThan(start)
    expect(events.slice(start + 1, resume).filter(e => e.kind === 'preparing' || e.kind === 'staged')).toEqual([])
  }
}
