import { test, expect } from '@playwright/test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchApp, newProject, driveExport, invokeCmd, tmpDir, forceCloseApp, importAndPlaceMedia } from './helpers/driver'
import { CLOSE_LIMIT_MS } from '../lib/process-cleanup.mjs'
import { exportAloneReserveMiB } from '../../src/shared/resource-policy'

const addon = fileURLToPath(new URL('../../native/index.js', import.meta.url))
const media = fileURLToPath(new URL('../fixtures/media/test_1080p_30fps_6s.mp4', import.meta.url))

test('export waits for transient working memory before starting production', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp()
  try {
    // The competitor below is a window lease, the editor's. With nothing to
    // spare past the reserve the export cannot run alone past it (ADR 0206),
    // so it waits; the target holds a 1080p working set whatever encodes it.
    const availableMib = exportAloneReserveMiB(await app.evaluate(() => process.getBuiltinModule('os').totalmem()) / 1048576)
    await app.evaluate((_electron, { addon, availableMib }) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const real = native.resourcesMemory
      native.resourcesMemory = async () => ({ ...await real(), availableMib })
    }, { addon, availableMib })
    await newProject(page, { parentFolder: tmpDir('weftcut-decode-admission-'), name: 'Decode admission', canvas: { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 } })
    await invokeCmd(page, 'app_settings_set', { patch: { resource_policy: { memory_mib: 4096 } } })
    const imported = await importAndPlaceMedia(page, { mediaAbsPath: media })
    await page.evaluate(mediaId => (window as any).__weftcutTest.waitMediaExportReady({ mediaId }), imported.mediaId)
    // Import's background work shares the CPU ledger. Drain it before testing
    // that this memory-only competitor cannot start export production early.
    try {
      await expect.poll(() => app.evaluate((_electron, addon) => {
        const native = process.getBuiltinModule('module').createRequire(addon)(addon)
        const { cpu_threads, waiting } = JSON.parse(native.resourcesSnapshot())
        return { cpu_threads, waiting }
      }, addon), { timeout: 30_000 }).toEqual({ cpu_threads: 0, waiting: 0 })
    } catch (error) {
      // Keep what held the work back: memory pressure parks background work
      // with no thread in use, and only the status says so.
      await testInfo.attach('undrained-import-work', { contentType: 'application/json', body: JSON.stringify({
        status: await page.evaluate(() => window.api.resources.status()),
        ledger: await app.evaluate((_electron, addon) =>
          JSON.parse(process.getBuiltinModule('module').createRequire(addon)(addon).resourcesSnapshot()), addon),
      }) })
      throw error
    }
    await page.evaluate(() => {
      ;(window as any).__exportWaits = []
      window.api.resources.onExportWaiting(event => (window as any).__exportWaits.push(event))
    })
    const { resource_allocation: { work_mib: workMiB } } = await invokeCmd<{ resource_allocation: { work_mib: number } }>(page, 'app_settings_get')
    await app.evaluate(({ ipcMain }, { addon, workMiB }) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const handler = ipcMain._invokeHandlers.get('resources:plan-export')!
      const trace = { requests: 0, before: null as any, during: null as any, lease: null as number | null, released: false }
      ;(globalThis as any).__decodeAdmissionTrace = trace
      ipcMain._invokeHandlers.set('resources:plan-export', (event: any, request: any) => {
        // An export with a media source first admits its metadata preflight and
        // releases it before sizing the working set (exportResourcePlan.ts), so
        // the competitor meets the second admission, the working set, once.
        if (++trace.requests !== 2) return handler(event, request)
        // Leave one MiB less than the smallest plan needs: the export has to
        // wait whatever its plans weigh.
        const free = workMiB - JSON.parse(native.resourcesSnapshot()).reserved_mib
        trace.lease = native.resourcesReserve(0, free - Math.min(...request.options) + 1)
        trace.before = JSON.parse(native.resourcesSnapshot())
        return handler(event, request)
      })
    }, { addon, workMiB })
    const exporting = driveExport(page, {
      outputAbsPath: path.join(tmpDir('weftcut-decode-admission-out-'), 'out.mp4'),
      settings: { encoderEngine: 'native', decodeEngine: 'webcodecs', audio: { include: false } } }, { hook: 'exportTimeline' })
    exporting.catch(() => {})
    // The export said it waits. What the ledger holds now is what it held
    // with the competitor in the way; only then does the competitor leave.
    await expect.poll(() => page.evaluate(() => (window as any).__exportWaits.some((event: { reason: string }) => event.reason === 'busy')),
      { timeout: 60_000, message: 'the export never reported waiting for memory' }).toBe(true)
    // A window lease made outside an admitted plan is the editor's, so the
    // holders alone cannot see production that started without admission;
    // the export's own phase can.
    const phaseDuring = await page.evaluate(() => (window as any).__weftcutExportState?.kind as string | undefined)
    await app.evaluate((_electron, addon) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const trace = (globalThis as any).__decodeAdmissionTrace
      trace.during = JSON.parse(native.resourcesSnapshot())
      native.resourcesRelease(trace.lease); trace.released = true
    }, addon)
    const result = await exporting
    const trace = await app.evaluate(() => (globalThis as any).__decodeAdmissionTrace)
    await testInfo.attach('decoder-admission', { body: JSON.stringify({ result, trace }), contentType: 'application/json' })
    expect(result.done.ok, result.done.error).toBe(true)
    // Ownership, not totals: other holders (the editor's decoders, background
    // work) may move while the export waits; the export itself holds nothing.
    expect(trace.during.holders.filter((h: { kind: string }) => h.kind === 'export'),
      'the export held resources while it was waiting for them').toEqual([])
    expect(phaseDuring, 'the export left preparation while it was waiting for memory').toBe('preparing')
    expect(trace.released).toBe(true)
    expect(await page.evaluate(() => (window as any).__weftcutExportPerf.totalFrames)).toBe(180)
  } finally { await app.close() }
})

test('completed encoding waits for the occupied processing slot before mux', async ({}, testInfo) => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-mux-slot-'), name: 'Mux slot', canvas: { width: 320, height: 240, fpsNum: 30, fpsDen: 1 } })
    const trackId = await invokeCmd<string>(page, 'add_track')
    await invokeCmd(page, 'add_color_layer', { trackId, color: { r: 255, g: 0, b: 0, a: 1 }, tStartUs: 0, durationUs: 1_000_000 })
    const settings = await invokeCmd<any>(page, 'app_settings_get')
    await app.evaluate(({ ipcMain }, { addon, allocation }) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      native.resourcesConfigure(JSON.stringify({ ...allocation, cpu_threads: 1, task_threads: 1, background_jobs: 1 }))
      const trace = { muxes: 0, released: false }
      ;(globalThis as any).__muxSlotTrace = trace
      const handler = ipcMain._invokeHandlers.get('backend:invokePublished')!
      ipcMain._invokeHandlers.set('backend:invokePublished', async (event: any, request: any) => {
        if (request.channel !== 'mux_export') return handler(event, request)
        trace.muxes++
        // The competitor holds the one processing slot until the test frees it.
        const slot = native.resourcesReserve(1, 64)
        ;(globalThis as any).__muxSlotRelease = () => { native.resourcesRelease(slot); trace.released = true }
        return handler(event, request)
      })
    }, { addon, allocation: settings.resource_allocation })
    await page.evaluate(() => {
      const w = window as any
      w.__muxWaits = []
      window.api.on('export:mux_wait', (wait: unknown) => w.__muxWaits.push(wait))
    })
    const exporting = driveExport(page, { outputAbsPath: path.join(tmpDir('weftcut-mux-slot-out-'), 'out.mp4'), settings: { audio: { include: false } } }, { hook: 'exportTimeline' })
    exporting.catch(() => {})
    try {
      // The wait is visible while the slot is held: the job reads queued and
      // says the file comes next. Only then does the competitor leave.
      await expect.poll(() => page.evaluate(() => (window as any).__muxWaits.some((w: any) => w.waiting === true)),
        { timeout: 60_000, message: 'the mux never reported waiting for the processing slot' }).toBe(true)
      await expect(page.locator('.export-progress-panel')).toContainText('the file is written automatically')
    } finally {
      await app.evaluate(() => (globalThis as any).__muxSlotRelease?.())
    }
    const result = await exporting
    await testInfo.attach('slot-export', { body: JSON.stringify(result), contentType: 'application/json' })
    expect(result.done.ok, result.done.error).toBe(true)
    expect(await app.evaluate(() => (globalThis as any).__muxSlotTrace)).toEqual({ muxes: 1, released: true })
    expect(await page.evaluate(() => (window as any).__muxWaits.map((w: any) => w.waiting))).toEqual([true, false])
  } finally { await app.close() }
})

test('test cleanup bounds a blocked graceful quit', async () => {
  // After the limit the cleanup writes its report (up to 15 s for the Windows
  // process list) and waits up to 3 s for the tree to go.
  const bound = CLOSE_LIMIT_MS + 30_000
  test.setTimeout(bound + 60_000)
  const { app } = await launchApp()
  try {
    await app.evaluate(({ app }) => app.on('before-quit', (event: any) => event.preventDefault()))
    const closing = app.close()
    const outcome = await Promise.race([
      closing.then(() => 'closed', error => String(error)),
      new Promise<string>(resolve => setTimeout(() => resolve('close remained pending'), bound)),
    ])
    expect(outcome).not.toBe('close remained pending')
    expect(outcome).toContain('graceful close timed out')
  } finally { forceCloseApp(app) }
})

test('the minimum target rejects a 1080p export the host cannot hold alone and recovers after a settings edit', async ({}, testInfo) => {
  test.setTimeout(120_000)
  const { app, page } = await launchApp()
  try {
    // The host has nothing to spare past its reserve, so the export cannot
    // run alone either (ADR 0206) and the Memory target is what decides.
    const availableMib = exportAloneReserveMiB(await app.evaluate(() => process.getBuiltinModule('os').totalmem()) / 1048576)
    await app.evaluate((_electron, { addon, availableMib }) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const real = native.resourcesMemory
      native.resourcesMemory = async () => ({ ...await real(), availableMib })
    }, { addon, availableMib })
    await newProject(page, { parentFolder: tmpDir('weftcut-minimum-target-'), name: 'Minimum target', canvas: { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 } })
    const imported = await importAndPlaceMedia(page, { mediaAbsPath: media })
    await page.evaluate(mediaId => (window as any).__weftcutTest.waitMediaExportReady({ mediaId }), imported.mediaId)
    await invokeCmd(page, 'app_settings_set', { patch: { resource_policy: { memory_mib: 1024 } } })
    const output = path.join(tmpDir('weftcut-minimum-out-'), 'out.mp4')
    const settings = { encoderEngine: 'native', decodeEngine: 'webcodecs', audio: { include: false } }
    await page.evaluate(() => {
      ;(window as any).__exportWaits = []
      window.api.resources.onExportWaiting(event => (window as any).__exportWaits.push(event))
    })
    const rejected = await driveExport(page, { outputAbsPath: output, settings }, { hook: 'exportTimeline' })
    await testInfo.attach('minimum-target-rejection', { body: JSON.stringify(rejected), contentType: 'application/json' })
    expect(rejected.done.ok).toBe(false)
    expect(rejected.done.error).toContain('resource-capacity-exceeded')
    // Refused for a plan no wait can make fit, and without having queued.
    expect(rejected.done.error).toContain('"reason":"budget-too-small"')
    expect(await page.evaluate(() => (window as any).__exportWaits), 'a plan that cannot fit was queued instead of refused').toEqual([])
    expect((await invokeCmd<any>(page, 'app_settings_get')).resource_policy.memory_mib).toBe(1024)
    // The user changes the target explicitly; rejection itself never edits it.
    await invokeCmd(page, 'app_settings_set', { patch: { resource_policy: { memory_mib: 3072 } } })
    await expect.poll(async () => (await page.evaluate(() => window.api.resources.status())).pressure, { timeout: 30_000 }).toBe('normal')
    const recovered = await driveExport(page, { outputAbsPath: output, settings }, { hook: 'exportTimeline' })
    expect(recovered.done.ok, recovered.done.error).toBe(true)
    expect(await page.evaluate(() => (window as any).__weftcutExportPerf.totalFrames)).toBe(180)
  } finally { await app.close() }
})

test('a native export behind a held processing slot queues, names the wait, and starts when the slot frees', async () => {
  test.setTimeout(90_000)
  const { app, page } = await launchApp({ locale: 'zh-CN' })
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-native-busy-'), name: 'Native busy', canvas: { width: 320, height: 240, fpsNum: 30, fpsDen: 1 } })
    const trackId = await invokeCmd<string>(page, 'add_track')
    await invokeCmd(page, 'add_color_layer', { trackId, color: { r: 255, g: 0, b: 0, a: 1 }, tStartUs: 0, durationUs: 1_000_000 })
    const settings = await invokeCmd<any>(page, 'app_settings_get')
    await app.evaluate((_electron, { addon, allocation }) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      native.resourcesConfigure(JSON.stringify({ ...allocation, cpu_threads: 1, task_threads: 1, background_jobs: 1 }))
      ;(globalThis as any).__busyProcessingReservation = native.resourcesReserve(1, 64)
    }, { addon, allocation: settings.resource_allocation })
    await page.evaluate(outputAbsPath => {
      const w = window as any
      w.__busyWaits = []; w.__busyDone = null
      window.api.resources.onExportWaiting(event => w.__busyWaits.push(event))
      void w.__weftcutTest.exportTimeline({ outputAbsPath, settings: { encoderEngine: 'native', audio: { include: false } } })
        .then(() => { w.__busyDone = { ok: true } }, (error: unknown) => { w.__busyDone = { ok: false, error: String(error) } })
    }, path.join(tmpDir('weftcut-native-busy-out-'), 'out.mp4'))
    // Admission has no deadline: the export reads queued, says it starts by
    // itself, and is still waiting well past the old 15 s bound.
    await page.waitForFunction(() => (window as any).__busyWaits.some((e: any) => e.reason === 'busy'))
    await expect(page.locator('.export-progress-panel')).toContainText('之后将自动开始导出')
    await page.waitForTimeout(16_000)
    expect(await page.evaluate(() => (window as any).__busyDone)).toBeNull()
    await app.evaluate((_electron, addon) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      native.resourcesRelease((globalThis as any).__busyProcessingReservation)
      ;(globalThis as any).__busyProcessingReservation = undefined
    }, addon)
    await page.waitForFunction(() => (window as any).__busyDone !== null, undefined, { timeout: 30_000 })
    expect(await page.evaluate(() => (window as any).__busyDone)).toEqual({ ok: true })
  } finally {
    try {
      await app.evaluate((_electron, addon) => {
        const native = process.getBuiltinModule('module').createRequire(addon)(addon)
        const id = (globalThis as any).__busyProcessingReservation
        if (Number.isInteger(id)) native.resourcesRelease(id)
      }, addon)
    } finally { await app.close() }
  }
})

test('cancelling queued export returns immediately and a later export can start', async () => {
  const { app, page } = await launchApp()
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-queued-cancel-'), name: 'Queued cancel', canvas: { width: 320, height: 240, fpsNum: 30, fpsDen: 1 } })
    const trackId = await invokeCmd<string>(page, 'add_track')
    await invokeCmd(page, 'add_color_layer', { trackId, color: { r: 1, g: 0, b: 0, a: 1 }, tStartUs: 0, durationUs: 1_000_000 })
    const settings = await invokeCmd<any>(page, 'app_settings_get')
    await app.evaluate((_electron, { addon, allocation }) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      native.resourcesConfigure(JSON.stringify({ ...allocation, cpu_threads: 1, task_threads: 1, background_jobs: 1 }))
      ;(globalThis as any).__queuedCompetitor = native.resourcesReserve(1, 64)
    }, { addon, allocation: settings.resource_allocation })
    const folder = tmpDir('weftcut-queued-cancel-out-')
    await page.evaluate(outputAbsPath => {
      const w = window as any
      w.__queuedWaiting = false; w.__queuedDone = false
      window.api.resources.onExportWaiting(() => { w.__queuedWaiting = true })
      void w.__weftcutTest.exportTimeline({ outputAbsPath, settings: { audio: { include: false } } })
        .catch(() => {}).finally(() => { w.__queuedDone = true })
    }, path.join(folder, 'cancelled.mp4'))
    await page.waitForFunction(() => {
      const w = window as any
      if (!w.__queuedWaiting || w.__weftcutExportState?.kind !== 'preparing') return false
      w.__weftcutExportState.onCancel()
      return true
    })
    // The competitor still holds the slot (it is released below), so settling
    // here is settling without admission.
    await page.waitForFunction(() => (window as any).__queuedDone)
    const remaining = await app.evaluate((_electron, addon) => {
      const native = process.getBuiltinModule('module').createRequire(addon)(addon)
      const snapshot = JSON.parse(native.resourcesSnapshot())
      native.resourcesRelease((globalThis as any).__queuedCompetitor)
      return snapshot
    }, addon)
    expect(remaining.reserved_mib).toBe(64)
    expect(remaining.cpu_threads).toBe(1)
    const result = await driveExport(page, { outputAbsPath: path.join(folder, 'completed.mp4'), settings: { audio: { include: false } } }, { hook: 'exportTimeline' })
    expect(result.done.ok, result.done.error).toBe(true)
  } finally { await app.close() }
})
