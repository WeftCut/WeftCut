import { EventEmitter } from 'node:events'
import { rootComposition } from '../../state/model'
import { viewerIpc } from '../../../shared/nativeViewer'
import { app, sharedTexture } from 'electron'
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { hardwareEnvironment, loadInspection } from '../../desktopEnvironment'
import type { Host } from '../worker'
import { startWorker } from '../worker/process'
import { capacity, ended, invalid, picture, plan, progress, ready, refused } from '../worker/testing/scripted'
import { ScriptedWorker } from '../worker/testing/launch'
import { setup, accepted } from '../governor/testing/budgets'
import { Script, stagedVideos, timeline } from '../document/testing/fixture'
import type { Device } from './outputs'
import { device } from './testing/device'
import { inspection, viewer } from './policy'

function ipc() {
  const events = new EventEmitter()
  return Object.assign(events, { handle: events.on.bind(events) })
}

function report(editor: { send: ReturnType<typeof vi.fn>, ipc: EventEmitter }, senderFrame: object) {
  const { view, revision, firstEpoch, root } = editor.send.mock.calls.at(-1)![1]
  editor.ipc.emit(viewerIpc.observe, { senderFrame }, {
    kind: 'position', view, revision, firstEpoch, root, epoch: firstEpoch, sequence: '1',
    playing: false, audibleUs: '0', pageObservedUs: '7',
  })
}

const spies = vi.hoisted(() => ({ loaded: vi.fn(), spawn: vi.fn(), quit: vi.fn(), fork: vi.fn() }))
vi.mock('electron', () => ({
  app: Object.assign(new EventEmitter(), { quit: spies.quit }), utilityProcess: { fork: spies.fork },
  sharedTexture: { importSharedTexture: vi.fn(), sendSharedTexture: vi.fn() },
}))
vi.mock('node:fs', async actual => ({ ...await actual<typeof import('node:fs')>(), existsSync: () => true }))
vi.mock('./electron', async actual => { spies.loaded(); return actual() })
vi.mock('../worker', () => ({
  startWorker: (host: Host) => {
    const worker = new ScriptedWorker(host.launch, host.event)
    spies.spawn(host, worker)
    return worker
  },
}))

beforeEach(() => {
  vi.useFakeTimers()
  app.removeAllListeners()
  vi.clearAllMocks()
})

test('packaging and the switch gate the module, subscriptions and launches before the first open', async () => {
  const editor = Object.assign(new EventEmitter(), { ipc: ipc(), send: vi.fn() })
  const project = new Script(timeline().p)
  const subscribe = vi.spyOn(project, 'subscribe')
  async function boot(packaged: boolean, mode?: string) {
    const module = await loadInspection(packaged, mode)
    const host = module?.startInspection({
      gpu: null, luid: null, project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
      guard: vi.fn(), release: vi.fn(),
      environment: hardwareEnvironment([], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
    })
    expect(host?.arguments ?? []).toEqual(!packaged && (mode === 'viewer' || mode === 'copy') ? [viewerIpc.argument] : !packaged && mode === '1' ? [viewerIpc.clockArgument] : [])
    host?.watch(editor as unknown as Electron.WebContents)
    editor.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(0)
  }
  await boot(true, '1')
  await boot(false)
  await boot(false, 'true')
  await boot(true, 'viewer')
  await boot(true, 'copy')
  expect(editor.send).not.toHaveBeenCalled()
  expect(spies.loaded).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  expect(editor.eventNames()).toEqual([])
  expect(editor.ipc.eventNames()).toEqual([])
  expect(subscribe).not.toHaveBeenCalled()
  expect(spies.spawn).not.toHaveBeenCalled()
  await boot(false, '1')
  expect(editor.ipc.eventNames()).toEqual([viewerIpc.observe])
  expect(editor.send).toHaveBeenCalledWith(viewerIpc.message, { kind: 'preparing' })
  expect(spies.loaded).toHaveBeenCalledOnce()
  expect(subscribe).toHaveBeenCalledOnce()
  expect(spies.spawn).toHaveBeenCalledOnce()
  editor.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
  editor.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
  expect(project.listeners.size).toBe(1)
  editor.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  expect(project.listeners.size).toBe(0)
  for (const event of ['render-process-gone', 'destroyed']) {
    editor.emit('did-finish-load')
    expect(project.listeners.size).toBe(1)
    editor.emit(event)
    expect(project.listeners.size).toBe(0)
  }
  for (const mode of ['viewer', 'copy']) {
    editor.removeAllListeners()
    editor.ipc.removeAllListeners()
    await boot(false, mode)
    expect(editor.ipc.eventNames()).toEqual([viewerIpc.observe, viewerIpc.summary, viewerIpc.release, viewerIpc.text, viewerIpc.availability, viewerIpc.yielded])
    expect(editor.send).toHaveBeenCalledWith(viewerIpc.message, {
      kind: 'preparing', scope: { view: expect.any(String), revision: expect.any(String) },
    })
    editor.emit('destroyed')
  }
})

test('will-quit returns immediately without preventing or re-entering application quit', async () => {
  const project = new Script(timeline().p)
  const module = await loadInspection(false, '1')
  const host = module!.startInspection({
    gpu: null, luid: null, project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
    guard: vi.fn(), release: vi.fn(),
    environment: hardwareEnvironment([], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
  })
  host.editorLoaded()
  await vi.advanceTimersByTimeAsync(0)
  expect(spies.spawn).toHaveBeenCalled()
  const preventDefault = vi.fn()
  const listeners = app.listeners('will-quit')
  expect(listeners.map(listener => listener({ preventDefault }))).toEqual([undefined])
  expect(preventDefault).not.toHaveBeenCalled()
  expect(project.listeners.size).toBe(0)
  await vi.runAllTimersAsync()
  expect(spies.quit).not.toHaveBeenCalled()
})

test.each(['throw', 'refuse', 'accept'])('probe guard %s preserves the probe and releases only held PIDs', async mode => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
  const project = new Script(timeline().p)
  const module = await loadInspection(false, '1')
  const release = vi.fn()
  const guard = vi.fn(() => { if (mode === 'throw') throw Error('denied /app/probe'); return mode === 'accept' })
  const pids: number[] = []
  spies.fork.mockImplementation(() => {
    const pid = 100 + pids.length
    pids.push(pid)
    const child = Object.assign(new EventEmitter(), { pid, postMessage(message: { lane?: string }) {
      if (!message.lane) return
      child.emit('message', { type: 'result', verdict: { ok: true, reason: null } })
      child.emit('exit', 0)
    } })
    queueMicrotask(() => {
      child.emit('spawn')
      child.emit('message', { type: 'ready' })
    })
    return child
  })
  const host = module!.startInspection({
    gpu: null, luid: null, project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() }, guard, release,
    environment: hardwareEnvironment(['nvdec'], vi.fn()), store: { get: () => null, put: vi.fn() },
  })
  host.editorLoaded()
  await vi.advanceTimersByTimeAsync(0)
  host.filesChanged()
  await vi.advanceTimersByTimeAsync(0)
  expect(pids.length).toBeGreaterThan(1)
  expect(guard.mock.calls).toEqual(pids.map(pid => [pid]))
  expect(kill).not.toHaveBeenCalled()
  expect(release.mock.calls).toEqual(mode === 'accept' ? guard.mock.calls : [])
  expect(warn.mock.calls).toEqual(mode === 'accept' ? [] : [[expect.stringMatching(/native-video.*not guarded/)]])
  if (mode === 'throw') expect(warn).toHaveBeenCalledWith(expect.stringContaining('denied /app/probe'))
  host.quit()
})

test('replacing the editor revokes the previous main frame even with a valid opening', async () => {
  const module = (await loadInspection(false, '1'))!
  const project = new Script(timeline().p)
  const app = module.startInspection({
    gpu: null, luid: null, project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
    guard: vi.fn(), release: vi.fn(),
    environment: hardwareEnvironment([], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
  })
  const old = Object.assign(new EventEmitter(), { ipc: ipc(), send: vi.fn(), mainFrame: {} })
  const current = Object.assign(new EventEmitter(), { ipc: ipc(), send: vi.fn(), mainFrame: {} })
  app.watch(old as unknown as Electron.WebContents)
  old.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(0)
  const worker = spies.spawn.mock.calls[0][1] as ScriptedWorker
  worker.serve()
  app.watch(current as unknown as Electron.WebContents)
  report(old, old.mainFrame)
  expect(worker.observe).not.toHaveBeenCalled()
  report({ ipc: current.ipc, send: old.send }, current.mainFrame)
  expect(worker.observe).toHaveBeenCalledOnce()
  app.quit()
})

test('only the loaded main frame returns a byte loan and its renderer loss settles the remainder', async () => {
  const module = (await loadInspection(false, 'copy'))!
  const desktop = await import('.')
  const { options } = setup()
  const create = desktop.createPlayback
  vi.spyOn(desktop, 'createPlayback').mockImplementation(inputs => create({ ...inputs, budgets: options }))
  const editor = Object.assign(new EventEmitter(), { ipc: ipc(), send: vi.fn(), mainFrame: {} })
  const project = new Script(timeline().p)
  module.startInspection({
    gpu: null, luid: null, project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
    guard: vi.fn(), release: vi.fn(),
    environment: hardwareEnvironment([], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
  }).watch(editor as unknown as Electron.WebContents)
  editor.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(0)
  const [host, worker] = spies.spawn.mock.calls[0] as [Host, ScriptedWorker]
  const scope = worker.scope()
  const grant = accepted(host.governor.plan({ ...plan, scope }, new Map()))
  if (grant.outputs.kind !== 'bytes') throw Error('wrong route')
  worker.send({ kind: 'Ready', body: { ...ready, scope } })
  await vi.advanceTimersByTimeAsync(0)
  report(editor, {})
  expect(worker.observe).not.toHaveBeenCalled()
  report(editor, editor.mainFrame)
  expect(worker.observe).toHaveBeenCalledOnce()
  const releases = grant.outputs.views.map((bytes, output) => {
    const release = vi.fn()
    worker.send({ kind: 'Picture', release, bytes, body: { ...picture, scope, publication: { ...picture.publication, output } } })
    expect(editor.send.mock.calls.at(-1)![1].bytes).toBe(bytes)
    return release
  })
  const id = editor.send.mock.calls.at(-1)![1].picture.id
  editor.ipc.emit(viewerIpc.release, { senderFrame: {} }, id)
  for (const release of releases) expect(release).not.toHaveBeenCalled()
  editor.ipc.emit(viewerIpc.release, { senderFrame: editor.mainFrame }, id)
  expect(releases.at(-1)).toHaveBeenCalledOnce()
  expect(releases[0]).not.toHaveBeenCalled()
  editor.emit('render-process-gone')
  for (const release of releases) expect(release).toHaveBeenCalledOnce()
  expect(worker.shutdown).toHaveBeenCalledOnce()
})

test('the viewer uses the application pool interface and its adapter identity', async () => {
  const module = (await loadInspection(false, 'viewer'))!
  const desktop = await import('.')
  const create = vi.spyOn(desktop, 'createPlayback')
  const gpu = { openPool: vi.fn() }
  const luid = '12345678:87654321'
  const host = module.startInspection({
    gpu, luid, project: () => null, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
    guard: vi.fn(), release: vi.fn(),
    environment: hardwareEnvironment([], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
  })
  const page = create.mock.calls[0][0].viewer
  expect(page?.gpu).toBe(gpu)
  expect(page?.luid).toBe(luid)
  host.quit()
})

async function platformEditor(mode: '1' | 'viewer' | 'copy', guard = vi.fn(), adapter: Device = device(), platform = 'win32', project = new Script(timeline().p)) {
  const module = (await loadInspection(false, mode))!
  const desktop = await import('.')
  const { options, settings, limits, background } = setup()
  const create = desktop.createPlayback
  vi.spyOn(desktop, 'createPlayback').mockImplementation(inputs => create({
    ...inputs, budgets: options,
    resolve: async () => ({ ok: true, lane: 'd3d11va', device: null, reason: null }),
  }))
  const editor = Object.assign(new EventEmitter(), { ipc: ipc(), send: vi.fn() })
  const frame = vi.fn((): object => { throw Error('frame detached') })
  Object.defineProperty(editor, 'mainFrame', { get: frame })
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
  try {
    module.startInspection({
      ...adapter, project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
      guard, release: vi.fn(),
      environment: hardwareEnvironment(['d3d11va'], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
    }).watch(editor as unknown as Electron.WebContents)
  } finally { vi.unstubAllGlobals() }
  editor.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(0)
  const [host, worker] = spies.spawn.mock.calls[0] as [Host, ScriptedWorker]
  return { editor, frame, host, worker, settings, limits, options, background }
}

test.each([['copy', 'bytes', 'sessions'], ['viewer', 'shared-d3d11', 'sessions'], ['viewer', 'shared-d3d11', 'area']] as const)(
  '%s on %s one slot over the %s bound keeps every eligible layer of one file', async (mode, delivery, bound) => {
    vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
    const { p, first } = timeline()
    const root = rootComposition(p)
    const [track] = root.tracks
    const ids = ['c', 'a', 'b']
    root.tracks = ids.map(id => ({ ...track, id: 'track-' + id, layers: [{ ...track.layers[0], id }] }))
    root.transitions = []
    const { editor, host, worker, options, settings } = await platformEditor(mode, vi.fn(), device(), 'win32', new Script(p))
    const limit = ids.length - 1
    const area = 320 * 240
    if (bound === 'sessions') settings.preview_gpu_sessions = limit
    else settings.preview_gpu_pixel_area = area * limit
    function quote() {
      const clips = stagedVideos(worker.last).map((video, slot) => ({ ...plan.clips[0], ...video, slot, clipIndex: slot }))
      const slots = clips.map(({ slot, decodePath }) => ({ ...capacity.slots[0], slot, width: 320, height: 240,
        codedPixels: BigInt(area), inputBytes: BigInt(area * 8),
        sourceKind: decodePath.lane === 'sw' ? 'planes' as const : 'd3d11' as const }))
      const body = { ...plan, scope: worker.scope(), slots, clips, delivery, requireHardware: worker.last.requireHardware }
      const answer = host.governor.plan(body, new Map())
      worker.send({ kind: 'Planned', body })
      return { body, answer }
    }
    if (mode === 'viewer') {
      const { body, answer } = quote()
      if (!('reason' in answer)) throw Error('expected a new plan')
      expect(answer.reason).toBe(bound)
      worker.send({ kind: 'Refused', body: { ...refused, scope: body.scope, reason: { admissionDenied: answer.reason } }, planDenial: answer })
      await vi.advanceTimersByTimeAsync(0)
    }
    const { body, answer } = quote()
    const grant = accepted(answer)
    expect(grant.maxActiveDecoders).toBe(body.slots.length)
    worker.send({ kind: 'Ready', body: { ...ready, scope: body.scope, delivery, outputCount: viewer.outputCount } })
    const loans = accepted(host.governor.capacity({ ...capacity, scope: body.scope, slots: body.slots }))
    expect(loans).toHaveLength(body.slots.length)
    const used = mode === 'viewer' ? limit : 0
    expect(options.preview.snapshot()).toMatchObject({ sessions: { used }, codedPixelArea: { used: used * area } })
    const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
    const { events } = JSON.parse(inspect('playback'))
    const plans = events.filter((e: { kind: string }) => e.kind === 'Planned')
    expect(plans).toHaveLength(mode === 'viewer' ? 2 : 1)
    expect(plans.at(-1).clips).toMatchObject(ids.map(layerId => ({
      layerId, mediaId: mode === 'viewer' && layerId === 'c' ? 'sw:c' : first,
      lane: mode === 'viewer' && layerId !== 'c' ? 'd3d11va' : 'sw',
    })))
    expect(events.some((e: { kind: string }) => ['denied', 'yielded', 'offerSkipped'].includes(e.kind))).toBe(false)
    const serving = events.at(-1)
    expect(serving.kind).toBe('serving')
    if (mode === 'viewer') expect(serving.degrade).toMatchObject({
      bounds: [bound], layerIds: ['c'], asked: { sessions: ids.length, area: ids.length * area },
      limits: { sessions: settings.preview_gpu_sessions, area: settings.preview_gpu_pixel_area },
    })
    else expect(serving.degrade).toBeUndefined()
    for (const loan of loans) loan.release()
    grant.fixed.release()
    grant.outputs.lease.release()
    editor.emit('destroyed')
  })

test('one sampler follows observed decreases from first subscription to last unsubscribe', async () => {
  const { editor } = await platformEditor('copy')
  const [desktop] = vi.mocked((await import('.')).createPlayback).mock.calls[0]
  const { onRelease } = desktop.budgets.resources
  let reserved = 3
  const snapshot = vi.spyOn(await import('../../resources'), 'resourceSnapshot').mockImplementation(() => ({
    active: 0, waiting: 0, reserved_mib: reserved, cpu_threads: 0,
  }))
  const sample = () => vi.advanceTimersByTime(inspection.ledgerSampleMs)
  sample()
  expect(snapshot).not.toHaveBeenCalled()
  const a = vi.fn()
  const b = vi.fn()
  const stop = onRelease(a)
  const last = onRelease(b)
  reserved++
  sample()
  expect(snapshot).toHaveBeenCalledTimes(2)
  expect(a).not.toHaveBeenCalled()
  reserved--
  sample()
  sample()
  expect(a).toHaveBeenCalledOnce()
  expect(b).toHaveBeenCalledOnce()
  stop()
  reserved--
  sample()
  expect(a).toHaveBeenCalledOnce()
  expect(b).toHaveBeenCalledTimes(2)
  last()
  snapshot.mockClear()
  sample()
  expect(snapshot).not.toHaveBeenCalled()
  const restart = onRelease(a)
  reserved--
  sample()
  expect(a).toHaveBeenCalledTimes(2)
  restart()
  editor.emit('destroyed')
})

test('the sampler ignores batch rollback, a late decoder, Ended and the last reader of the denied output set', async () => {
  const { editor, worker, host, limits, options, background } = await platformEditor('copy')
  const [desktop] = vi.mocked((await import('.')).createPlayback).mock.calls[0]
  options.resources.onRelease = desktop.budgets.resources.onRelease
  const snapshot = vi.spyOn(await import('../../resources'), 'resourceSnapshot').mockImplementation(() => ({
    active: 0, waiting: 0, cpu_threads: 0, ...options.resources.snapshot(),
  }))
  const sample = () => vi.advanceTimersByTimeAsync(inspection.ledgerSampleMs)
  const scope = worker.scope()
  background(2)
  const grant = accepted(host.governor.plan({ ...plan, scope }, new Map()))
  worker.serve()
  const one = { ...capacity.slots[0], width: 1, height: 1, codedPixels: 1n, inputBytes: 4n }
  const [decoder] = accepted(host.governor.capacity({ ...capacity, scope, slots: [{ ...one, slot: 1 }] }))
  limits.memory = options.resources.snapshot().reserved_mib + 1
  expect(host.governor.capacity({ ...capacity, scope, slots: [one] })).toMatchObject({ reason: 'resource' })
  await sample()
  expect(snapshot).not.toHaveBeenCalled()
  grant.fixed.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'resource' } } })
  await sample()
  expect(snapshot).toHaveReturnedWith(expect.objectContaining({ reserved_mib: options.resources.snapshot().reserved_mib }))
  decoder.release()
  await sample()
  expect(worker.stages).toHaveLength(1)
  grant.outputs.lease.release()
  await sample()
  expect(worker.stages).toHaveLength(1)
  background(1)
  await sample()
  expect(worker.stages).toHaveLength(2)
  snapshot.mockClear()
  await sample()
  expect(snapshot).not.toHaveBeenCalled()
  editor.emit('destroyed')
})

test.each(['ledger', 'preview', 'buffers'] as const)('the journal records only a %s wake that retries, with live budgets', async cause => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const { editor, worker, host, limits, options, background } = await platformEditor('copy')
  const { preview, buffers, resources } = options
  const sample = vi.spyOn(await import('../../resources'), 'resourceSnapshot')
  const holders = [{ kind: 'proxy', mib: 2, threads: 1 }]
  sample.mockReturnValue({ active: 1, waiting: 0, reserved_mib: 2, holders, cpu_threads: 1 })
  background(3)
  buffers.release(buffers.reserve('motif', 1))
  await vi.advanceTimersByTimeAsync(0)
  const scope = worker.scope()
  const onRelease = vi.spyOn(resources, 'onRelease')
  limits.memory = resources.snapshot().reserved_mib
  const denial = host.governor.plan({ ...plan, scope }, new Map())
  if (!('reason' in denial)) throw Error('expected a denial')
  expect(denial.reason).toBe('resource')
  const reason = { admissionDenied: denial.reason }
  worker.send({ kind: 'Refused', body: { ...refused, scope, reason }, planDenial: denial })
  expect(onRelease).toHaveBeenCalledOnce()
  const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
  const events = () => JSON.parse(inspect('playback')).events as { kind: string }[]
  expect(events().at(-1)).toMatchObject({ kind: 'offerSkipped', scope: { view: String(scope.view), revision: String(scope.revision) },
    reason: 'resource', asked: 1, held: resources.snapshot().reserved_mib, limit: limits.memory, editor: 0, blocked: false })
  limits.memory++
  if (cause === 'preview') preview.release(preview.reserve('pixi', { width: 1, height: 1 }, 1))
  if (cause === 'buffers') buffers.release(buffers.reserve('motif', 1))
  if (cause === 'ledger') background(2)
  await vi.advanceTimersByTimeAsync(0)
  const rows = events()
  expect(rows.filter(e => e.kind === 'wake')).toEqual([expect.objectContaining({
    worker: String(host.launch.worker), cause, holders, reservedMiB: 2,
    preview: (await import('../../previewGpuBudget')).previewGpuBudget.snapshot(),
    buffers: (await import('../../gpuBufferBudget')).gpuBufferBudget.snapshot(),
  })])
  expect(rows.slice(-3).map(e => e.kind)).toEqual(['wake', 'preparing', 'staged'])
  editor.emit('destroyed')
})

test('a local sessions denial cannot borrow earlier memory numbers from the same session', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const { editor, worker, host, limits, options } = await platformEditor('viewer')
  vi.spyOn(await import('../../resources'), 'resourceSnapshot').mockImplementation(() => ({
    active: 0, waiting: 0, cpu_threads: 0, ...options.resources.snapshot(),
  }))
  const scope = worker.scope()
  const slot = { ...capacity.slots[0], width: 1, height: 1, codedPixels: 1n, inputBytes: 4n }
  const pixi = options.preview.reserve('pixi', slot, 1)!
  const delivery = host.launch.delivery
  const grant = accepted(host.governor.plan({ ...plan, scope, delivery, requireHardware: true }, new Map()))
  worker.send({ kind: 'Ready', body: { ...ready, scope, delivery, outputCount: viewer.outputCount } })
  // One Pixi session would cover the one-MiB shortfall if the units were mixed.
  limits.memory = options.resources.snapshot().reserved_mib
  expect(host.governor.capacity({ ...capacity, scope, slots: [slot] })).toMatchObject({ reason: 'resource' })
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'sessions' } } })
  expect(editor.send).toHaveBeenLastCalledWith(viewerIpc.message, { kind: 'clear', reason: 'denied' })
  const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
  expect(JSON.parse(inspect('playback')).events.at(-1)).toEqual({
    kind: 'offerSkipped', scope: { view: String(scope.view), revision: String(scope.revision) },
    reason: 'sessions', blocked: false, atMs: expect.any(Number),
  })
  editor.emit('destroyed')
  options.preview.release(pixi)
})

test('only the watched editor main frame can report a yield', async () => {
  const { editor, frame, worker, host, settings, options } = await platformEditor('viewer')
  const mainFrame = {}
  frame.mockReturnValue(mainFrame)
  const scope = worker.scope()
  const delivery = host.launch.delivery
  const grant = accepted(host.governor.plan({ ...plan, scope, delivery, requireHardware: true }, new Map()))
  worker.send({ kind: 'Ready', body: { ...ready, scope, delivery, outputCount: viewer.outputCount } })
  settings.preview_gpu_sessions = 1
  const pixi = options.preview.reserve('pixi', { width: 1, height: 1 }, 1)
  expect(host.governor.capacity({ ...capacity, scope, slots: [{ ...capacity.slots[0], sourceKind: 'd3d11' }] })).toMatchObject({ reason: 'sessions' })
  grant.fixed.release()
  grant.outputs.lease.release()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'sessions' } } })
  const identity = { view: String(scope.view), revision: String(scope.revision) }
  for (const senderFrame of [null, {}]) editor.ipc.emit(viewerIpc.yielded, { senderFrame }, identity)
  await vi.advanceTimersByTimeAsync(0)
  expect(worker.stages).toHaveLength(1)
  editor.ipc.emit(viewerIpc.yielded, { senderFrame: mainFrame }, identity)
  await vi.advanceTimersByTimeAsync(0)
  expect(worker.stages).toHaveLength(2)
  editor.emit('destroyed')
  options.preview.release(pixi)
})

test('a detached main frame returns the shared picture before any import', async () => {
  const { editor, frame, host, worker } = await platformEditor('viewer')
  const delivery = 'shared-d3d11'
  const scope = worker.scope()
  const grant = accepted(host.governor.plan({ ...plan, scope, delivery, requireHardware: true }, new Map()))
  worker.send({ kind: 'Ready', body: { ...ready, scope, delivery, outputCount: viewer.outputCount } })
  await vi.advanceTimersByTimeAsync(0)
  const sender = {}
  frame.mockReturnValueOnce(sender)
  report(editor, sender)
  frame.mockClear()
  const release = vi.fn()
  worker.send({ kind: 'Picture', body: { ...picture, delivery: 'shared-d3d11', scope }, release })
  await vi.advanceTimersByTimeAsync(0)
  expect(frame).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
  editor.emit('destroyed')
  worker.send({ kind: 'Ended', body: { ...ended, scope } })
  expect(release).toHaveBeenCalledOnce()
  grant.fixed.release()
  grant.outputs.lease.release()
})

test('only GPU child loss retires the Windows shared worker', async () => {
  const { editor, host, worker } = await platformEditor('viewer')
  expect(host.launch.delivery).toBe('shared-d3d11')
  const children: EventEmitter = app
  children.emit('child-process-gone', {}, { type: 'Utility' })
  expect(worker.shutdown).not.toHaveBeenCalled()
  children.emit('child-process-gone', {}, { type: 'GPU' })
  expect(worker.shutdown).toHaveBeenCalledOnce()
  editor.emit('destroyed')
})

test.each([
  ['1', true, false, 'shared-d3d11', 'd3d11va'],
  ['1', true, true, 'shared-d3d11', 'd3d11va'],
  ['viewer', true, true, 'shared-d3d11', 'd3d11va'],
  ['viewer', true, false, 'bytes', 'sw'],
  ['1', false, true, 'bytes', 'sw'],
  ['viewer', false, true, 'bytes', 'sw'],
  ['copy', true, true, 'bytes', 'sw'],
] as const)('Windows %s with adapter %s and pool %s stages %s', async (mode, hardware, poolAvailable, delivery, lane) => {
  const { gpu, luid } = device()
  const { editor, host, worker } = await platformEditor(mode, vi.fn(), {
    gpu: poolAvailable ? gpu : null, luid: hardware ? luid : null,
  })
  expect(host.launch.delivery).toBe(delivery)
  expect(worker.last.requireHardware).toBe(delivery === 'shared-d3d11')
  const pool = worker.last.project.media_pool as Record<string, { kind: string, decode_path?: { lane: string } }>
  const lanes = Object.values(pool).filter(item => item.kind === 'Video').map(item => item.decode_path?.lane)
  expect(new Set(lanes)).toEqual(new Set([lane]))
  if (mode === 'copy') expect(app.listenerCount('child-process-gone')).toBe(0)
  editor.emit('destroyed')
})

test('the E2E journal keeps the requesting session and the ledger at yield time', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const resources = await import('../../resources')
  const sample = vi.spyOn(resources, 'resourceSnapshot')
  const ledger = (mib: number) => ({
    active: 1, waiting: 0, reserved_mib: mib, cpu_threads: 0, holders: [{ kind: 'editor', mib, threads: 0 }],
  })
  try {
    const { editor, frame } = await platformEditor('copy')
    const mainFrame = {}
    frame.mockReturnValue(mainFrame)
    const scope = { view: '1', revision: '1' }
    sample.mockReturnValue(ledger(1))
    editor.ipc.emit('decodeSession:cmd', { senderFrame: mainFrame }, 'first', { type: 'request' })
    editor.ipc.emit('decodeSession:cmd', { senderFrame: mainFrame }, 'second', { type: 'request' })
    editor.ipc.emit('decodeSession:cmd', { senderFrame: mainFrame }, 'first', { type: 'release' })
    editor.ipc.emit(viewerIpc.yielded, { senderFrame: mainFrame }, scope)
    sample.mockReturnValue(ledger(2))
    const journal = JSON.parse((app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection())
    expect(journal.lastRequest).toEqual({ session: 'second', sequence: 2 })
    expect(journal.events.at(-1)).toMatchObject({ kind: 'yielded', scope, reservedMiB: 1, holders: ledger(1).holders })
    expect(journal.holders).toEqual(ledger(2).holders)
    editor.emit('destroyed')
  } finally {
    sample.mockRestore()
    vi.unstubAllEnvs()
  }
})

test('only the watched main frame can park and the journal samples each transition at delivery', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const resources = await import('../../resources')
  const sample = vi.spyOn(resources, 'resourceSnapshot')
  const { editor, frame, worker, host } = await platformEditor('copy')
  const senderFrame = {}
  frame.mockReturnValue(senderFrame)
  worker.serve()
  const signal = (value: string) => editor.ipc.emit(viewerIpc.availability, { senderFrame }, value)
  for (const senderFrame of [null, {}]) editor.ipc.emit(viewerIpc.availability, { senderFrame }, 'hidden')
  expect(worker.park).not.toHaveBeenCalled()
  const inspect = () => JSON.parse((app as typeof app & { nativeVideoInspection(): string }).nativeVideoInspection())
  const ledger = (mib: number) => ({
    active: 1, waiting: 0, reserved_mib: mib, cpu_threads: 0, holders: [{ kind: 'editor', mib, threads: 0 }],
  })
  sample.mockReturnValue(ledger(1))
  const [loan] = accepted(host.governor.capacity({ ...capacity, scope: worker.scope(), slots: [capacity.slots[0]] }))
  signal('hidden')
  expect(worker.park).toHaveBeenCalledOnce()
  expect(inspect().events.at(-1).kind).toBe('serving')
  sample.mockReturnValue(ledger(2))
  loan.release()
  await vi.advanceTimersByTimeAsync(0)
  sample.mockReturnValue(ledger(3))
  signal('available')
  await vi.advanceTimersByTimeAsync(0)
  expect(inspect().events.slice(-4)).toMatchObject([
    { kind: 'parked', reason: 'hidden', holders: ledger(2).holders, reservedMiB: 2 },
    { kind: 'resumed', holders: ledger(3).holders, reservedMiB: 3 },
    { kind: 'preparing' }, { kind: 'staged' },
  ])
  signal('crop')
  editor.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  signal('effect')
  editor.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(0)
  expect(spies.spawn).toHaveBeenCalledTimes(2)
  editor.emit('destroyed')
})

test('the playback journal snapshots each decoder capacity denial at answer time and skips grants', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const { editor, host, worker, options, limits } = await platformEditor('copy')
  const snapshot = vi.spyOn(await import('../../resources'), 'resourceSnapshot')
  const ledger = (mib: number) => ({
    active: 1, waiting: 0, reserved_mib: mib, cpu_threads: 0, holders: [{ kind: 'proxy', mib, threads: 1 }],
  })
  vi.spyOn((await import('../../previewGpuBudget')).previewGpuBudget, 'snapshot').mockImplementation(options.preview.snapshot)
  vi.spyOn((await import('../../gpuBufferBudget')).gpuBufferBudget, 'snapshot').mockImplementation(options.buffers.snapshot)
  const preview = options.preview.snapshot()
  const question = { ...capacity, scope: worker.scope(), slots: [capacity.slots[0]] }
  snapshot.mockReturnValue(ledger(3))
  const [lease] = accepted(host.governor.capacity(question))
  expect(snapshot).not.toHaveBeenCalled()
  const first = performance.timeOrigin + performance.now()
  const held = options.buffers.snapshot().used_bytes
  limits.bytes = held
  const buffers = options.buffers.snapshot()
  const bytes = host.governor.capacity(question)
  expect(bytes).toMatchObject({ reason: 'bytes', detail: expect.stringContaining(`asked=${held} held=${held} limit=${held}`) })
  lease.release()
  editor.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  editor.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(1)
  const [next, replacement] = spies.spawn.mock.calls[1] as [Host, ScriptedWorker]
  snapshot.mockReturnValue(ledger(7))
  limits.memory = 0
  const second = performance.timeOrigin + performance.now()
  const resource = next.governor.capacity({ ...question, scope: replacement.scope() })
  expect(resource).toMatchObject({ reason: 'resource', detail: expect.stringContaining('limit=0') })
  snapshot.mockReturnValue(ledger(9))
  const inspect = (app as typeof app & { nativeVideoInspection(section?: string): string }).nativeVideoInspection
  const rows = (section?: string) => JSON.parse(inspect(section)).events.filter((e: { kind: string }) => e.kind === 'capacityDenied')
  const wire = (scope: ReturnType<ScriptedWorker['scope']>) => ({
    view: String(scope.view), revision: String(scope.revision), session: String(scope.session),
  })
  expect(rows('playback')).toEqual([
    { kind: 'capacityDenied', atMs: first, worker: String(host.launch.worker), scope: wire(question.scope),
      denial: bytes, preview, buffers, reservedMiB: 3, holders: ledger(3).holders },
    { kind: 'capacityDenied', atMs: second, worker: String(next.launch.worker), scope: wire(replacement.scope()),
      denial: resource, preview, buffers: options.buffers.snapshot(), reservedMiB: 7, holders: ledger(7).holders },
  ])
  expect(rows()).toEqual([])
  editor.emit('destroyed')
})

test.each([['1', '1'], ['0', 'viewer']] as const)('build %s mode %s takes no capacity journal snapshot', async (build, mode) => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', build)
  const { editor, host, limits } = await platformEditor(mode)
  const [desktop] = vi.mocked((await import('.')).createPlayback).mock.calls[0]
  expect(desktop.capacityDenied).toBeUndefined()
  expect(desktop.wake).toBeUndefined()
  expect(desktop.offerSkipped).toBeUndefined()
  const snapshot = vi.spyOn(await import('../../resources'), 'resourceSnapshot')
  limits.bytes = 0
  expect(host.governor.capacity(capacity)).toMatchObject({ reason: 'bytes' })
  expect(snapshot).not.toHaveBeenCalled()
  editor.emit('destroyed')
})

test('the playback journal identifies each guarded PID even when launches spawn in reverse order', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const guard = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
  const { editor, host } = await platformEditor('copy', guard)
  editor.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  editor.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(0)
  const next = spies.spawn.mock.calls[1][0] as Host
  expect(next.guard!(41)).toBe(false)
  expect(host.guard!(73)).toBe(true)
  expect(guard.mock.calls).toEqual([[41], [73]])
  const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
  expect(JSON.parse(inspect('playback')).events).toEqual(expect.arrayContaining([
    { kind: 'spawned', worker: String(next.launch.worker), pid: 41, atMs: expect.any(Number) },
    { kind: 'spawned', worker: String(host.launch.worker), pid: 73, atMs: expect.any(Number) },
  ]))
  editor.emit('destroyed')
})

test('viewer evidence retains a whole window independently of the short journal and never retains pixels', async () => {
  vi.spyOn(await import('../../resources'), 'resourceSnapshot').mockReturnValue({
    active: 0, waiting: 0, reserved_mib: 0, cpu_threads: 0, holders: [],
  })
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const { editor, worker, host } = await platformEditor('copy')
  const inspect = (section?: string) => JSON.parse((app as typeof app & {
    nativeVideoInspection(section?: string): string
  }).nativeVideoInspection(section))
  const scope = worker.scope()
  vi.advanceTimersByTime(1)
  worker.send({ kind: 'Planned', body: { ...plan, scope } })
  worker.serve()
  const { pictureLimit } = inspect('playback')
  expect(pictureLimit).toBeGreaterThanOrEqual(20 * 120)
  const atMs = performance.timeOrigin + performance.now()
  for (let i = 0; i <= pictureLimit; i++) {
    worker.send({ kind: 'Picture', bytes: new Uint8Array(8), release() {},
      body: { ...picture, scope, publication: { ...picture.publication, ticket: BigInt(i) } } })
  }
  for (let i = 0; i <= inspection.history; i++) {
    worker.send({ kind: 'Progress', body: { ...progress, scope, counters: { ...progress.counters, published: BigInt(i) } } })
  }
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: 'shutdown' } })
  worker.send({ kind: 'Failure', reason: { kind: 'boundary' } })
  worker.send({ kind: 'Invalid', body: { ...invalid, scope } })
  const planDenial = { reason: 'bytes', detail: 'GPU bytes asked=4 held=2 limit=5' } as const
  worker.send({ kind: 'Refused', body: { ...refused, scope }, planDenial })
  worker.send({ kind: 'Exit', exit: { kind: 'runtime', code: 1 } })
  const data = inspect('playback')
  const wire = (value: unknown) => JSON.parse(JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v))
  const id = String(host.launch.worker)
  expect(data.leadFrames).toBe(worker.last.policy.leadFrames)
  expect(data.events).toContainEqual({ kind: 'Planned', atMs, worker: id, scope: wire(scope), delivery: plan.delivery,
    slots: plan.slots.length, slotQuotes: wire(plan.slots), lanes: plan.clips.map(c => c.decodePath.lane),
    clips: plan.clips.map(c => ({ clipIndex: c.clipIndex, layerId: c.layerId, mediaId: c.mediaId, lane: c.decodePath.lane })) })
  expect(data.events).toContainEqual({ kind: 'Ended', atMs, worker: id, scope: wire(scope), reason: 'shutdown' })
  expect(data.events).toContainEqual({ kind: 'Failure', atMs, worker: id, reason: { kind: 'boundary' } })
  expect(data.events).toContainEqual({ kind: 'Invalid', atMs, worker: id, scope: wire(scope), reason: wire(invalid.error) })
  expect(data.events).toContainEqual({ kind: 'Refused', atMs, worker: id, scope: wire(scope), reason: wire(refused.reason), planDenial })
  expect(data.events).toContainEqual({ kind: 'Exit', atMs, worker: id, exit: { kind: 'runtime', code: 1 } })
  expect(data.events).toContainEqual(expect.objectContaining({ kind: 'serving', scope: wire(scope) }))
  expect(data.pictures).toHaveLength(pictureLimit)
  expect(data.pictures[0]).toEqual(wire({ atMs, worker: id, scope, publication: { ...picture.publication, ticket: 1n },
    selections: picture.selections, timing: picture.timing }))
  expect(data.progress).toHaveLength(inspection.history)
  expect(data.progress[0]).toEqual(wire({ atMs, worker: id, scope, counters: { ...progress.counters, published: 1n } }))
  expect(inspect()).not.toHaveProperty('pictures')
  expect(inspect().events).toHaveLength(inspection.history)
  editor.emit('destroyed')
})

test('only E2E viewers collect playback evidence', async () => {
  vi.spyOn(await import('../../resources'), 'resourceSnapshot').mockReturnValue({
    active: 0, waiting: 0, reserved_mib: 0, cpu_threads: 0, holders: [],
  })
  vi.stubEnv('WEFTCUT_E2E_BUILD', '0')
  const target = app as typeof app & { nativeVideoInspection?: (section: string) => string }
  delete target.nativeVideoInspection
  const guard = vi.fn()
  const { editor, host } = await platformEditor('viewer', guard)
  expect(host.guard).toBe(guard)
  expect(target.nativeVideoInspection).toBeUndefined()
  expect(host.launch.mode).toBe('viewer')
  editor.emit('destroyed')
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const module = (await loadInspection(false, '1'))!
  const project = new Script(timeline().p)
  const inspectionHost = module.startInspection({
    gpu: null, luid: null, project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
    guard: vi.fn(), release: vi.fn(),
    environment: hardwareEnvironment([], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
  })
  inspectionHost.editorLoaded()
  await vi.advanceTimersByTimeAsync(0)
  const ordinary = spies.spawn.mock.calls[1][0] as Host
  expect(() => ordinary.guard!(19)).not.toThrow()
  const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
  expect(JSON.parse(inspect('playback'))).not.toHaveProperty('pictures')
  expect(JSON.parse(inspect('playback')).pids).toEqual([19])
  inspectionHost.quit()
})

test('the journal reports the effective viewer lead staged under the E2E override', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  vi.stubEnv('WEFTCUT_NATIVE_VIDEO', 'copy')
  vi.stubEnv('WEFTCUT_E2E_VIDEO_LEAD', '0')
  vi.resetModules()
  vi.doUnmock('./electron')
  const { editor, worker } = await platformEditor('copy')
  const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
  expect(worker.last.policy.leadFrames).toBe(0)
  expect(JSON.parse(inspect('playback')).leadFrames).toBe(worker.last.policy.leadFrames)
  editor.emit('destroyed')
})

test.each(['0', '1'])('E2E=%s keeps picture IPC identical and only the viewer journal times each loan', async build => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', build)
  const target = app as typeof app & { nativeVideoInspection?: (section: string) => string }
  delete target.nativeVideoInspection
  const { editor, host, worker, frame } = await platformEditor('copy')
  const senderFrame = {}
  frame.mockReturnValue(senderFrame)
  const scope = worker.scope()
  const grant = accepted(host.governor.plan({ ...plan, scope }, new Map()))
  worker.serve()
  const epoch = editor.send.mock.calls.at(-1)![1].firstEpoch
  report(editor, senderFrame)
  const origin = performance.timeOrigin + performance.now()
  const page = vi.mocked((await import('.')).createPlayback).mock.calls[0][0].viewer!
  const clock = vi.spyOn(await import('../../../shared/nativeViewer'), 'pictureNow')
  const send = vi.fn(() => vi.advanceTimersByTime(3))
  editor.send.mockImplementation(send)
  const bytes = Uint8Array.of(3, 1, 4, 1)
  for (const id of ['1', '2']) {
    const publication = { ...picture.publication, epoch: BigInt(epoch), ticket: BigInt(id) }
    worker.send({ kind: 'Picture', bytes, body: { ...picture, scope, publication }, release: vi.fn() })
    const expected = { kind: 'picture', picture: {
      id, delivery: 'bytes', width: plan.width, height: plan.height, view: String(scope.view),
      revision: String(scope.revision), epoch, positionUs: String(publication.positionUs),
    }, bytes }
    const actual = editor.send.mock.calls.at(-1)!
    expect(actual).toStrictEqual([viewerIpc.message, expected])
    expect(JSON.stringify(actual[1])).toBe(JSON.stringify(expected))
  }
  editor.ipc.emit(viewerIpc.release, { senderFrame }, '2')
  vi.advanceTimersByTime(5)
  editor.ipc.emit(viewerIpc.release, { senderFrame }, '1')
  if (build === '1') {
    const journal = JSON.parse(target.nativeVideoInspection!('playback'))
    expect(journal.pictures).toMatchObject([
      { id: '1', worker: String(host.launch.worker), atMs: origin, sending: origin, sent: origin + 3, acknowledged: origin + 11 },
      { id: '2', worker: String(host.launch.worker), atMs: origin + 3, sending: origin + 3, sent: origin + 6, acknowledged: origin + 6 },
    ])
    expect(journal.overwritten).toBe(0)
  } else {
    expect(clock).not.toHaveBeenCalled()
    expect(page).not.toHaveProperty('stage')
    expect(target.nativeVideoInspection).toBeUndefined()
  }
  grant.fixed.release()
  grant.outputs.lease.release()
  editor.emit('destroyed')
})

test('a failed send and a loan settled on teardown have no measured acknowledgement', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const { editor, host, worker, frame } = await platformEditor('copy')
  const senderFrame = {}
  frame.mockReturnValue(senderFrame)
  const scope = worker.scope()
  const grant = accepted(host.governor.plan({ ...plan, scope }, new Map()))
  worker.serve()
  const epoch = BigInt(editor.send.mock.calls.at(-1)![1].firstEpoch)
  report(editor, senderFrame)
  editor.send.mockImplementationOnce(() => { throw Error('closed') })
  for (const ticket of [1n, 2n]) {
    worker.send({ kind: 'Picture', bytes: Uint8Array.of(1), release: vi.fn(),
      body: { ...picture, scope, publication: { ...picture.publication, epoch, ticket } } })
  }
  editor.emit('destroyed')
  const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
  const { pictures } = JSON.parse(inspect('playback'))
  expect(pictures[0]).not.toHaveProperty('sent')
  expect(pictures[1]).toHaveProperty('sent')
  for (const row of pictures) expect(row).not.toHaveProperty('acknowledged')
  grant.fixed.release()
  grant.outputs.lease.release()
})

test.each([['1', '1'], ['0', 'copy'], ['1', 'viewer']] as const)(
  'build %s mode %s leaves the pipe probe off without an E2E byte viewer', async (build, mode) => {
    vi.stubEnv('WEFTCUT_E2E_BUILD', build)
    const { editor, host } = await platformEditor(mode)
    expect(host.launch).not.toHaveProperty('onPictureRead')
    editor.emit('destroyed')
  })

test.each([['copy', 'bytes'], ['viewer', 'shared-d3d11']] as const)(
  'the %s journal pairs pipe duration with the same publication and keeps only the payload length', async (mode, delivery) => {
    vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
    const { editor, host, worker, frame } = await platformEditor(mode)
    const senderFrame = {}
    frame.mockReturnValue(senderFrame)
    const scope = worker.scope()
    const grant = accepted(host.governor.plan({ ...plan, scope, delivery, requireHardware: worker.last.requireHardware }, new Map()))
    worker.send({ kind: 'Ready', body: { ...ready, scope, delivery, outputCount: viewer.outputCount } })
    const epoch = BigInt(editor.send.mock.calls.at(-1)![1].firstEpoch)
    report(editor, senderFrame)
    const bytes = new Uint8Array(16).subarray(4, 12)
    for (const ticket of [1n, 2n]) {
      const publication = { ...picture.publication, epoch, ticket }
      const body = { ...picture, scope, publication }
      if (delivery === 'bytes') {
        if (ticket === 1n) host.launch.onPictureRead!(publication, 13)
        worker.send({ kind: 'Picture', bytes, body, release: vi.fn() })
      } else {
        frame.mockImplementation(() => { throw Error('frame gone') })
        worker.send({ kind: 'Picture', body: { ...body, delivery: 'shared-d3d11' }, release: vi.fn() })
      }
    }
    const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
    const { pictures } = JSON.parse(inspect('playback'))
    if (delivery === 'bytes') {
      expect(pictures[0]).toMatchObject({ id: '1', pipeMs: 13, payloadBytes: bytes.byteLength })
    } else {
      expect(pictures[0]).toMatchObject({ id: '1', payloadBytes: 0 })
      expect(pictures[0]).not.toHaveProperty('pipeMs')
    }
    expect(pictures[1]).not.toHaveProperty('pipeMs')
    for (const row of pictures) expect(row).not.toHaveProperty('bytes')
    editor.emit('destroyed')
    grant.fixed.release()
    grant.outputs.lease.release()
  })

test.each([['viewer', false], ['copy', false], ['1', false], ['viewer', true], ['copy', true], ['1', true]] as const)(
  '%s journal proves each grant with overrides=%s', async (mode, override) => {
    vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
    vi.stubEnv('WEFTCUT_NATIVE_VIDEO', mode)
    vi.stubEnv('WEFTCUT_E2E_VIDEO_SOFTWARE_THREADS', override ? '8' : undefined)
    const requested = override ? 3 : undefined
    vi.stubEnv('WEFTCUT_E2E_VIDEO_DECODER_THREADS', requested?.toString())
    vi.resetModules()
    vi.doUnmock('./electron')
    vi.spyOn(await import('../../resources'), 'resourceSnapshot').mockReturnValue({
      active: 0, waiting: 0, reserved_mib: 0, cpu_threads: 0, holders: [],
    })
    const { editor, worker, host } = await platformEditor(mode)
    const spawn = vi.fn<NonNullable<Host['spawn']>>(() => { throw Error('intercepted') })
    startWorker({ ...host, spawn, event: vi.fn() })
    const args = spawn.mock.calls[0][1]
    expect(args).not.toContain('--software-threads')
    expect(host.launch).not.toHaveProperty('softwareThreads')
    host.guard!(41)
    const inspect = (app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection
    const events = () => JSON.parse(inspect('playback')).events
    if (mode !== '1') expect(events()).toContainEqual(expect.objectContaining({
      kind: 'spawned', worker: String(host.launch.worker), pid: 41,
    }))
    const { DEFAULT_RESOURCE_POLICY, hydrateResourceAllocation, resolveResourcePolicy, resourceAllocation } =
      await import('../../../shared/resource-policy')
    const initial = resourceAllocation()
    onTestFinished(() => {
      hydrateResourceAllocation(initial)
      hydrateResourceAllocation()
    })
    let session = 0n
    function checkGrant(count: number, allocation: typeof initial) {
      const slots = Array.from({ length: count }, (_, slot) => ({ ...plan.slots[0], slot }))
      const scope = { ...worker.scope(), session: ++session }
      const quote = { ...plan, scope, slots, delivery: host.launch.delivery, requireHardware: worker.last.requireHardware }
      const grant = accepted(host.governor.plan(quote, new Map()))
      const ceiling = mode !== '1' && requested ? requested : Math.max(2, allocation.task_threads)
      expect(grant.softwareThreads).toBe(override ? 8 : mode === '1' ? 1 : allocation.task_threads)
      expect(grant.decoderThreads).toBe(Math.min(count, ceiling))
      worker.send({ kind: 'Planned', body: quote })
      expect(events().at(-1)).toMatchObject({
        kind: 'Planned', worker: String(host.launch.worker), scope: { session: String(scope.session) },
        slots: count, decoderThreads: grant.decoderThreads, softwareThreads: grant.softwareThreads,
      })
      grant.fixed.release()
      grant.outputs.lease.release()
    }
    const larger = resolveResourcePolicy(DEFAULT_RESOURCE_POLICY, undefined, 24)
    const many = larger.task_threads + 1
    checkGrant(many, initial)
    hydrateResourceAllocation(larger)
    for (const count of [many, 1, 0]) checkGrant(count, larger)
    // The journal's wrapper stays transparent: a retained credit still reaches the governor.
    const slots = [plan.slots[0]]
    const [loan] = accepted(host.governor.capacity({ ...capacity, slots }))
    const quote = { ...plan, scope: { ...worker.scope(), session: 9n }, slots, delivery: host.launch.delivery,
      requireHardware: worker.last.requireHardware, retained: [{ slot: slots[0].slot, owner: 1n, credit: 7n }] }
    const kept = accepted(host.governor.plan(quote, new Map([[7n, loan]])))
    expect(kept.retainedCredits).toEqual([7n])
    kept.fixed.release()
    kept.outputs.lease.release()
    loan.release()
    editor.emit('destroyed')
  })

test.each(['viewer', 'copy', '1'] as const)('Mac %s opens a fresh Mach channel only for viewer launches', async mode => {
  const open = vi.spyOn(await import('./iosurface'), 'openSurfaces').mockImplementation(() => ({
    name: 'example', accept: vi.fn(), allocate: vi.fn(), close: vi.fn(),
  }))
  const { worker, host, editor } = await platformEditor(mode, vi.fn(), { gpu: null, luid: null }, 'darwin')
  const viewer = mode === 'viewer'
  expect(open).toHaveBeenCalledTimes(Number(viewer))
  expect(host.rendezvous).toBe(open.mock.results[0]?.value)
  expect(host.launch.delivery).toBe(viewer ? 'shared-iosurface' : 'bytes')
  expect(worker.last.requireHardware).toBe(viewer)
  const children: EventEmitter = app
  children.emit('child-process-gone', {}, { type: 'GPU' })
  await vi.advanceTimersByTimeAsync(0)
  expect(worker.shutdown).toHaveBeenCalledTimes(Number(viewer))
  expect(open).toHaveBeenCalledTimes(viewer ? 2 : 0)
  editor.emit('destroyed')
})

test('the Mac viewer sends the selected RGBA surface to the page and waits for Chromium release', async () => {
  const handles = Array.from({ length: viewer.outputCount }, (_, i) => Buffer.alloc(8, i + 1))
  const close = vi.fn()
  vi.spyOn(await import('./iosurface'), 'openSurfaces').mockImplementation(() => ({
    name: 'example', accept: vi.fn(), allocate: () => ({ handles, send: vi.fn(), close }), close: vi.fn(),
  }))
  const imported = { release: vi.fn() }
  vi.mocked(sharedTexture.importSharedTexture).mockReturnValueOnce(imported as unknown as Electron.SharedTextureImported)
  const { editor, frame, host, worker } = await platformEditor('viewer', vi.fn(), { gpu: null, luid: null }, 'darwin')
  const sender = {}
  frame.mockReturnValue(sender)
  const scope = worker.scope()
  const delivery = 'shared-iosurface'
  const grant = accepted(host.governor.plan({ ...plan, scope, delivery, requireHardware: true, adapterLuid: null }, new Map()))
  worker.send({ kind: 'Ready', body: { ...ready, scope, delivery, outputCount: viewer.outputCount } })
  await vi.advanceTimersByTimeAsync(0)
  report(editor, sender)
  const release = vi.fn()
  worker.send({ kind: 'Picture', body: { ...picture, scope, delivery }, release })
  await vi.advanceTimersByTimeAsync(0)
  const [{ textureInfo, allReferencesReleased }] = vi.mocked(sharedTexture.importSharedTexture).mock.calls[0]
  expect(textureInfo.handle).toEqual({ ioSurface: handles[picture.publication.output] })
  expect(textureInfo.pixelFormat).toBe('rgba')
  expect(sharedTexture.sendSharedTexture).toHaveBeenCalledWith({ frame: sender, importedSharedTexture: imported },
    { type: viewerIpc.texture, picture: expect.objectContaining({ delivery }) })
  expect(imported.release).toHaveBeenCalledOnce()
  grant.fixed.release()
  grant.outputs.lease.release()
  expect(close).not.toHaveBeenCalled()
  expect(release).not.toHaveBeenCalled()
  allReferencesReleased!()
  expect(close).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
  editor.emit('destroyed')
})

test('only the current editor frame can answer a text request', async () => {
  const project = new Script(timeline().p)
  const { editor, frame, worker } = await platformEditor('copy', vi.fn(), device(), 'win32', project)
  const senderFrame = {}
  frame.mockReturnValue(senderFrame)
  const { textParamsDefault } = await import('../../state/mutations/add')
  project.edit(p => {
    const root = rootComposition(p)
    root.tracks[0].layers[0].params = textParamsDefault('Cove', root)
  })
  await vi.advanceTimersByTimeAsync(0)
  const [channel, command] = editor.send.mock.calls.at(-1)!
  expect(channel).toBe(viewerIpc.message)
  expect(command).toMatchObject({ kind: 'describe', text: { content: 'Cove' } })
  const answer = { kind: 'description', id: command.id, picture: null }
  editor.ipc.emit(viewerIpc.text, { senderFrame: {} }, answer)
  await vi.advanceTimersByTimeAsync(0)
  expect(worker.stages).toHaveLength(1)
  editor.ipc.emit(viewerIpc.text, { senderFrame }, answer)
  await vi.advanceTimersByTimeAsync(0)
  expect(Object.values(worker.last.pictures!)).toEqual([null])
  editor.emit('destroyed')
})

test('stored inputs stay with their plan and publication in the E2E playback journal', async () => {
  vi.stubEnv('WEFTCUT_E2E_BUILD', '1')
  const { editor, worker, host } = await platformEditor('copy')
  const scope = worker.scope()
  const key = 1n << 60n
  const sequences = { pictureLead: 7, pictureBehind: 3, pictureBytes: 800n,
    layers: [{ layerId: 'card', key, width: 16, height: 9, frames: 30 }] }
  worker.send({ kind: 'Planned', body: { ...plan, scope, sequences } })
  worker.serve()
  const inputs = { drawn: 1, hits: 0, peak: 2, overflow: false, arrivals: [
    { key, frame: 1, firstUse: 31n, margin: -2n, totalUs: 7n, uploadUs: 1n, file: { waitUs: 2n, readUs: 3n } },
  ] }
  worker.send({ kind: 'Picture', bytes: new Uint8Array(8), release() {}, body: { ...picture, scope, inputs } })
  const journal = JSON.parse((app as typeof app & { nativeVideoInspection(section: string): string }).nativeVideoInspection('playback'))
  const wire = (value: unknown) => JSON.parse(JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v))
  const attempt = { scope, worker: host.launch.worker }
  expect(journal.events).toContainEqual(expect.objectContaining(wire({ ...attempt, kind: 'Planned', sequences })))
  expect(journal.pictures).toMatchObject([wire({ ...attempt, publication: picture.publication, inputs })])
  editor.emit('destroyed')
})
