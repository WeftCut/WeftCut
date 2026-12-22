import { EventEmitter } from 'node:events'
import { app } from 'electron'
import { beforeEach, expect, test, vi } from 'vitest'
import { hardwareEnvironment, loadInspection } from '../../desktopEnvironment'
import { Script, timeline } from '../document/testing/fixture'

const spies = vi.hoisted(() => ({ loaded: vi.fn(), spawn: vi.fn(), quit: vi.fn(), fork: vi.fn() }))
vi.mock('electron', () => ({ app: Object.assign(new EventEmitter(), { quit: spies.quit }), utilityProcess: { fork: spies.fork } }))
vi.mock('node:fs', async actual => ({ ...await actual<typeof import('node:fs')>(), existsSync: () => true }))
vi.mock('./electron', async actual => { spies.loaded(); return actual() })
vi.mock('../worker', () => ({
  startWorker: () => { spies.spawn(); return { stage: () => true, shutdown: () => true } },
}))

beforeEach(() => {
  vi.useFakeTimers()
  app.removeAllListeners()
  vi.clearAllMocks()
})

test('packaging and the switch gate the module, subscriptions and launches before the first open', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const editor = new EventEmitter()
  const project = new Script(timeline().p)
  const subscribe = vi.spyOn(project, 'subscribe')
  async function boot(packaged: boolean, mode?: string) {
    const module = await loadInspection(packaged, mode)
    module?.startInspection({
      project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
      read: vi.fn(), guard: vi.fn(), release: vi.fn(),
      environment: hardwareEnvironment([], vi.fn()), store: { get: vi.fn(), put: vi.fn() },
    }).watch(editor as unknown as Electron.WebContents)
    editor.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(0)
  }
  await boot(true, '1')
  await boot(false)
  await boot(false, 'true')
  await boot(false, 'viewer')
  await boot(false, 'copy')
  expect(spies.loaded).not.toHaveBeenCalled()
  expect(editor.eventNames()).toEqual([])
  expect(subscribe).not.toHaveBeenCalled()
  expect(spies.spawn).not.toHaveBeenCalled()
  expect(warn.mock.calls).toEqual([[expect.stringContaining('viewer')], [expect.stringContaining('copy')]])
  await boot(false, '1')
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
})

test('will-quit returns immediately without preventing or re-entering application quit', async () => {
  const project = new Script(timeline().p)
  const module = await loadInspection(false, '1')
  const host = module!.startInspection({
    project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() },
    read: vi.fn(), guard: vi.fn(), release: vi.fn(),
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
  const guard = vi.fn(() => { if (mode === 'throw') throw Error('denied'); return mode === 'accept' })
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
    project: () => project, files: { statAsync: vi.fn(), probeMedia: vi.fn() }, read: vi.fn(), guard, release,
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
  host.quit()
})
