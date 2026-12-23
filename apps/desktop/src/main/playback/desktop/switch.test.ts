import { EventEmitter } from 'node:events'
import { viewerIpc } from '../../../shared/nativeViewer'
import { app } from 'electron'
import { beforeEach, expect, test, vi } from 'vitest'
import { hardwareEnvironment, loadInspection } from '../../desktopEnvironment'
import type { Host } from '../worker'
import { capacity, ended, picture, plan, ready } from '../worker/testing/scripted'
import { ScriptedWorker } from '../worker/testing/launch'
import { setup, accepted } from '../governor/testing/budgets'
import { Script, timeline } from '../document/testing/fixture'
import { device } from './testing/device'
import { viewer } from './policy'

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
vi.mock('electron', () => ({ app: Object.assign(new EventEmitter(), { quit: spies.quit }), utilityProcess: { fork: spies.fork } }))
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
  expect(spies.loaded).not.toHaveBeenCalled()
  expect(editor.eventNames()).toEqual([])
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
    expect(editor.ipc.eventNames()).toEqual([viewerIpc.observe, viewerIpc.summary, viewerIpc.release, viewerIpc.availability, viewerIpc.yielded])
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

async function windowsEditor(mode: 'viewer' | 'copy') {
  const module = (await loadInspection(false, mode))!
  const desktop = await import('.')
  const { options } = setup()
  const create = desktop.createPlayback
  vi.spyOn(desktop, 'createPlayback').mockImplementation(inputs => create({
    ...inputs, budgets: options,
    resolve: async () => ({ ok: true, lane: 'd3d11va', device: null, reason: null }),
  }))
  const project = new Script(timeline().p)
  const editor = Object.assign(new EventEmitter(), { ipc: ipc(), send: vi.fn() })
  const frame = vi.fn((): object => { throw Error('frame detached') })
  Object.defineProperty(editor, 'mainFrame', { get: frame })
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
  try {
    module.startInspection({
      ...device(), project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
      guard: vi.fn(), release: vi.fn(),
      environment: hardwareEnvironment(['d3d11va'], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
    }).watch(editor as unknown as Electron.WebContents)
  } finally { vi.unstubAllGlobals() }
  editor.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(0)
  const [host, worker] = spies.spawn.mock.calls[0] as [Host, ScriptedWorker]
  return { editor, frame, host, worker }
}

test('only the watched editor main frame can report a yield', async () => {
  const { editor, frame, worker } = await windowsEditor('copy')
  const mainFrame = {}
  frame.mockReturnValue(mainFrame)
  worker.serve()
  const scope = worker.scope()
  worker.send({ kind: 'Ended', body: { ...ended, scope, reason: { admissionDenied: 'sessions' } } })
  const identity = { view: String(scope.view), revision: String(scope.revision) }
  for (const senderFrame of [null, {}]) editor.ipc.emit(viewerIpc.yielded, { senderFrame }, identity)
  await vi.advanceTimersByTimeAsync(0)
  expect(worker.stages).toHaveLength(1)
  editor.ipc.emit(viewerIpc.yielded, { senderFrame: mainFrame }, identity)
  await vi.advanceTimersByTimeAsync(0)
  expect(worker.stages).toHaveLength(2)
  editor.emit('destroyed')
})

test('a detached main frame returns the shared picture before any import', async () => {
  const { editor, frame, host, worker } = await windowsEditor('viewer')
  const transport = 'shared-d3d11'
  const scope = worker.scope()
  const grant = accepted(host.governor.plan({ ...plan, scope, transport, requireHardware: true }, new Map()))
  worker.send({ kind: 'Ready', body: { ...ready, scope, transport, outputCount: viewer.outputCount } })
  await vi.advanceTimersByTimeAsync(0)
  const sender = {}
  frame.mockReturnValueOnce(sender)
  report(editor, sender)
  frame.mockClear()
  const release = vi.fn()
  worker.send({ kind: 'Picture', body: { ...picture, payloadKind: 'shared', scope }, release })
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
  const { editor, host, worker } = await windowsEditor('viewer')
  expect(host.launch.transport).toBe('shared-d3d11')
  const children: EventEmitter = app
  children.emit('child-process-gone', {}, { type: 'Utility' })
  expect(worker.shutdown).not.toHaveBeenCalled()
  children.emit('child-process-gone', {}, { type: 'GPU' })
  expect(worker.shutdown).toHaveBeenCalledOnce()
  editor.emit('destroyed')
})

test('Windows copy forces planes even when every video supports D3D11VA', async () => {
  const { editor, host } = await windowsEditor('copy')
  expect(host.launch.transport).toBe('planes')
  expect(app.listenerCount('child-process-gone')).toBe(0)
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
    const { editor, frame } = await windowsEditor('copy')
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
  const { editor, frame, worker, host } = await windowsEditor('copy')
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
