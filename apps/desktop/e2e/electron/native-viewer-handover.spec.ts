import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { AppSettings, AppSettingsPatch } from '../../src/shared/app-settings'
import type { ViewRevision } from '../../src/shared/nativeViewer'
import { PERFORMANCE_BUDGET_FIELDS } from '../../src/shared/performance-budgets'
import { RESOURCE_MEMORY_RANGE, WORK_FRACTION, type ResourceHolder } from '../../src/shared/resource-policy'
import { importAndPlaceMedia, invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver'
import { interiorTolerance, waitForProject } from './helpers/nativeViewer'

const mode = process.env.WEFTCUT_NATIVE_VIDEO
test.skip(mode !== 'viewer' && mode !== 'copy', 'Set WEFTCUT_NATIVE_VIDEO=viewer or copy')
const timeout = 90_000
const windows = process.platform === 'win32'
type Budget = {
  preview: { sessions: { used: number } }
  buffers: { preview_bytes: number }
  reservedMiB: number
  holders: ResourceHolder[]
}
type Journal = Budget & {
  lastRequest?: { session: string, sequence: number }
  events: (ViewRevision & { kind: string, reason?: { admissionDenied?: string }, scope?: ViewRevision } & Partial<Budget>)[]
}

async function inspect(app: ElectronApplication): Promise<Journal> {
  return JSON.parse(await app.evaluate(({ app }) =>
    (app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection()))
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
      const { r, g, b, a } = await api.weftcutSampleComposite(160, 90)
      if (a !== 255) empty = true
      return [r, g, b, a]
    }
    let before = await pixel()
    async function sample() {
      const s = api.nativeVideoScreen!()!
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

test('Pixi yields only while paused and waits for capacity after a denied retry, with an unbroken picture @serial', async () => {
  test.setTimeout(600_000)
  const parentFolder = tmpDir('viewer-handover-')
  const mediaAbsPath = join(parentFolder, 'blue.mp4')
  // Limited-range BT.709 blue. The lavfi colour source alone uses BT.601.
  execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'color=c=blue:size=3840x2160:rate=10:duration=20', '-vf', 'lutyuv=y=32:u=240:v=118',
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
    await settings({ build_quick_proxies_on_import: false, ...generous })
    const name = 'HandOver'
    await newProject(page, { parentFolder, name, canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 } })
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath }, { timeout })
    const projectId = await page.evaluate(() => window.__weftcutTest!.projectStoreSummary()!.project_id)
    const engineOwns = () => page.waitForFunction(() => {
      const api = window.__weftcutTest!
      return !!api.previewResourceProbe() && api.nativeVideoScreen!()?.owner === 'engine' && !api.activeClipProbe()
    }, undefined, { timeout })
    // The clip probe throws while no preview is mounted, and a reopened
    // project can mount the preview more than once.
    const waitForPixi = (reason: string) => page.waitForFunction(({ layerId, reason }) => {
      const api = window.__weftcutTest!
      return !!api.previewResourceProbe() && api.nativeVideoScreen!()?.reason === reason
        && api.activeClipProbe(layerId)?.spriteBound
    }, { layerId, reason }, { timeout })
    await waitForProject(page, projectId, timeout)
    await engineOwns()
    const engine = await inspect(app)
    expect(engine.preview.sessions.used).toBe(1)
    expect(engine.buffers.preview_bytes).toBeGreaterThan(0)
    const decoder = windows ? 0 : Math.ceil(await page.evaluate(path => window.api.resources.estimateDecoder(path), mediaAbsPath))
    const warm = () => invokeCmd<string>(page, 'add_effect', { layerId, kind: 'brightness' })
    const flip = (flip_h: boolean) => invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'VideoClip', flip_h } })
    let effectId = await warm()
    await waitForPixi('refused')
    await invokeCmd(page, 'project_save')
    await invokeCmd(page, 'project_close')
    await invokeCmd(page, 'project_open', { path: join(parentFolder, name) })
    await waitForProject(page, projectId, timeout)
    for (const scenario of ['paused', 'playing', 'too small', 'recovered'] as const) {
      if (scenario !== 'paused') effectId = await warm()
      await waitForPixi('refused')
      const fails = scenario === 'too small'
      const active = await page.evaluate(id => window.__weftcutTest!.activeClipProbe(id)!, layerId)
      const held = await inspect(app)
      if (windows) {
        expect(active.hwLane).toBe('d3d11va')
        expect((await gpu()).slotVram.usedBytes).toBeGreaterThan(0)
        expect(held.preview.sessions.used).toBe(1)
      } else {
        expect(['native-gpu', 'sw']).toContain(active.sourceKind)
        expect(held.preview.sessions.used).toBe(0)
      }
      const memory_mib = windows || fails ? RESOURCE_MEMORY_RANGE.max : await memoryTarget(page, engine, held, decoder)
      await settings({ resource_policy: { memory_mib }, performance_policy: { decoder_limit: fails ? 0 : windows ? 1 : null } })
      const before = await screen()
      if (scenario === 'playing') {
        await page.evaluate(() => window.__weftcutTest!.transportPlay())
        await page.waitForFunction(() => window.__weftcutTest!.previewResourceProbe()?.playing, undefined, { timeout })
      } else expect(await page.evaluate(() => window.__weftcutTest!.previewResourceProbe()!.playing)).toBe(false)
      const samples = await monitor(page)
      await invokeCmd(page, 'remove_effect', { layerId, effectId })
      if (scenario === 'playing') {
        await waitForPixi('denied')
        const denied = await screen()
        await page.waitForFunction(count => {
          const probe = window.__weftcutTest!.previewResourceProbe()!
          return probe.playing && probe.ownerCompositeCount > count
        }, denied.ownerCompositeCount, { timeout })
        expect((await screen()).yields).toBe(before.yields)
        await page.evaluate(() => window.__weftcutTest!.transportPause())
      }
      await page.waitForFunction(({ before, fails }) => {
        const s = window.__weftcutTest!.nativeVideoScreen!()!
        return fails ? (s.yieldGiveBacks.denied ?? 0) > (before.yieldGiveBacks.denied ?? 0)
          : s.owner === 'engine' && s.taken > before.taken
      }, { before, fails }, { timeout })
      if (fails) await waitForPixi('denied')
      const after = await screen()
      const observed = await samples.evaluate(stop => stop())
      await samples.dispose()
      expect(observed).toMatchObject({ empty: false, resumed: false, changed: false })
      expect(after.yields).toBe(before.yields + 1)
      const { events } = await inspect(app)
      const last = events.findLast(e => e.kind === (fails ? 'denied' : 'serving'))!
      const attempts = events.filter(e => e.view === last.view && e.revision === last.revision)
      const report = events.findLast(e => e.kind === 'yielded' && e.scope?.view === last.view && e.scope.revision === last.revision)!
      if (windows) expect(report.preview!.sessions.used).toBe(0)
      else expect(editor(held.holders) - editor(report.holders!)).toBeGreaterThanOrEqual(decoder)
      const denied = attempts.findIndex(e => e.kind === 'denied')
      expect(attempts[denied]?.reason?.admissionDenied).toBe(windows || fails ? 'sessions' : 'resource')
      const retry = attempts.slice(denied + 1).map(e => e.kind)
      expect(retry).toContain('staged')
      expect(retry.indexOf('serving')).toBeGreaterThan(retry.indexOf('staged'))
      if (!fails) {
        expect(after.picture).toMatchObject({ view: last.view, revision: last.revision })
        expect(observed.frozen).toBe(after.ownerCompositeCount)
        // Against Pixi's own picture of the frame, not a colour computed
        // outside the app: the two paths must agree whatever the file says.
        const drift = observed.picture.map((value, i) => Math.abs(value - observed.before[i]))
        expect(Math.max(...drift)).toBeLessThanOrEqual(interiorTolerance)
        expect((await gpu()).slotVram.usedBytes).toBe(0)
        continue
      }
      expect(retry).toContain('denied')
      expect(after.yieldGiveBacks.denied).toBe((before.yieldGiveBacks.denied ?? 0) + 1)
      const reopened = (await inspect(app)).lastRequest!
      expect(reopened.session).not.toBe(held.lastRequest!.session)
      await flip(true)
      await expect.poll(async () => (await inspect(app)).events.some(e =>
        e.kind === 'denied' && e.view === last.view && BigInt(e.revision) > BigInt(last.revision)), { timeout }).toBe(true)
      const target = 10_000_000
      await page.evaluate(us => window.__weftcutTest!.transportSeekUs(us), target)
      await page.waitForFunction(({ count, target }) => {
        const api = window.__weftcutTest!
        return api.activeClipProbe()?.boundFramePtsUs === target && api.previewResourceProbe()!.ownerCompositeCount > count
      }, { count: after.ownerCompositeCount, target }, { timeout })
      const live = (await inspect(app)).lastRequest!
      expect(live.sequence).toBeGreaterThan(reopened.sequence)
      expect(live.session).toBe(reopened.session)
      expect(await screen()).toMatchObject({ owner: 'pixi', yields: after.yields })
      await settings(generous)
      await flip(false)
      await engineOwns()
    }
  } finally {
    try {
      if (original) await settings({ build_quick_proxies_on_import: original.build_quick_proxies_on_import,
        performance_policy: { decoder_limit: original.performance_policy?.decoder_limit ?? null,
          gpu_buffer_mib: original.performance_policy?.gpu_buffer_mib ?? null },
        resource_policy: { memory_mib: original.resource_policy?.memory_mib ?? null } })
    } finally { await app.close() }
  }
})
