import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { beforeEach, expect, test, vi } from 'vitest'
import { classKeyOf, resolveHwLane, type DecodeCapabilityStore } from '../../decode-capability'
import { runDecodeProbe, type DecodeProbeRequest } from '../../decodeProbeProcess'
import { hardwareEnvironment } from '../../desktopEnvironment'
import { inspectionResolver } from './hardware'
import { inspection } from './policy'

const request = { path: '/home/u/clip.mp4', classKey: classKeyOf('h264', 'yuv420p', 320, 240) }
const gpu = async () => ({ gpuDevice: [{ vendorId: 7, deviceId: 9, driverVersion: 'v' }] })
const store = () => ({ get: vi.fn<DecodeCapabilityStore['get']>(() => null), put: vi.fn() })
const signal = () => new AbortController().signal
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })

class Child extends EventEmitter {
  postMessage = vi.fn()
}

test('the disposable host dispatches the selected lane, device and native deadline', () => {
  const backend = { previewGpuProbe: vi.fn(), previewHwProbe: vi.fn() }
  const { path } = request
  const { timeoutMs } = inspection.probe
  const device = '/dev/dri/renderD9'
  runDecodeProbe(backend, { path, lane: 'd3d11va', device: null, timeoutMs })
  runDecodeProbe(backend, { path, lane: 'nvdec', device: null, timeoutMs })
  runDecodeProbe(backend, { path, lane: 'vaapi', device, timeoutMs })
  runDecodeProbe(backend, { path, lane: 'videotoolbox', device: null })
  expect(backend.previewGpuProbe.mock.calls).toEqual([[path, timeoutMs]])
  expect(backend.previewHwProbe.mock.calls).toEqual([
    [path, 'nvdec', null, timeoutMs], [path, 'vaapi', device, timeoutMs], [path, 'videotoolbox', null, timeoutMs],
  ])
})

test('the conformance pin preserves software even when the requested accelerator is absent', () => {
  const environment = hardwareEnvironment(['software', 'nvdec', 'vaapi'], gpu)
  vi.stubEnv('WEFTCUT_FORCE_HW_LANE', 'vaapi')
  expect(environment.lanes).toEqual(['software', 'vaapi'])
  vi.stubEnv('WEFTCUT_FORCE_HW_LANE', 'd3d11va')
  expect(environment.lanes).toEqual(['software'])
})

test('VideoToolbox needs the Mac resolver and never enters the other probe process', async () => {
  const spawn = vi.fn(() => { throw Error('unexpected child') })
  const resolve = inspectionResolver({ environment: hardwareEnvironment(['videotoolbox'], gpu), store: store() },
    { spawn, kill: vi.fn(), reserve: () => vi.fn() })
  expect(await resolve(request, signal())).toMatchObject({ ok: false, reason: 'probe unavailable' })
  expect(spawn).not.toHaveBeenCalled()
})

test('the shipped lane walk and inspection agree on pinned, eligible, cached and device-specific verdicts', async () => {
  vi.spyOn(fs, 'readdirSync').mockReturnValue(['renderD9', 'card0', 'renderD8'] as never)
  for (const forced of [undefined, 'vaapi', 'd3d11va', 'absent']) {
    vi.stubEnv('WEFTCUT_FORCE_HW_LANE', forced)
    const lanes = forced === 'd3d11va' ? ['software', 'd3d11va'] : ['software', 'nvdec', 'vaapi']
    const environment = hardwareEnvironment(lanes, gpu)
    for (const cached of [null, true, false]) {
      for (const classKey of [request.classKey, classKeyOf('other', null, 8, 8)]) {
        const shipped = store()
        const machine = store()
        shipped.get.mockReturnValue(cached)
        machine.get.mockReturnValue(cached)
        function probe(lane: string, device: string | null) {
          return { ok: device === '/dev/dri/renderD9' || lane === 'd3d11va', reason: null }
        }
        const expected = await resolveHwLane({ ...environment, classKey, store: shipped, probe })
        const spawn = vi.fn(() => {
          const child = new Child()
          child.postMessage.mockImplementation((message: DecodeProbeRequest) => {
            if (!message.lane) return
            child.emit('message', { type: 'result', verdict: probe(message.lane, message.device) })
            child.emit('exit', 0)
          })
          queueMicrotask(() => child.emit('message', { type: 'ready' }))
          return child
        })
        const resolve = inspectionResolver({ environment, store: machine }, { spawn, kill: vi.fn(), reserve: () => vi.fn() })
        expect(await resolve({ ...request, classKey }, signal())).toEqual(expected)
        for (const { value } of spawn.mock.results) {
          expect(value.postMessage).toHaveBeenCalledWith(expect.objectContaining({ path: request.path }))
        }
        expect(machine.put).not.toHaveBeenCalled()
        expect(machine.get.mock.calls).toEqual(shipped.get.mock.calls)
        if (cached !== null) expect(spawn).not.toHaveBeenCalled()
        if (classKey === request.classKey && forced === 'vaapi' && cached === null) {
          expect(machine.get.mock.calls).toEqual(['renderD8', 'renderD9'].map(node =>
            ['vaapi', classKey, 'gpu:7:9:v', '/dev/dri/' + node]))
        }
      }
    }
  }
})

test('the macOS resolver rechecks session shutdown and only sees a read-only machine store', async () => {
  const machine = store()
  let available = true
  const resolve = inspectionResolver({
    environment: hardwareEnvironment(['videotoolbox'], gpu), store: machine,
    macResolver: cache => async a => {
      cache.put('videotoolbox', a.classKey, 'gpu', true)
      return { ok: available, lane: available ? 'videotoolbox' : null, device: null, reason: null }
    },
  }, { spawn: vi.fn(), kill: vi.fn(), reserve: vi.fn() })
  expect((await resolve(request, signal())).ok).toBe(true)
  available = false
  expect((await resolve(request, signal())).ok).toBe(false)
  expect(machine.put).not.toHaveBeenCalled()
})

test('superseded and crashed children cannot lend their positive to a newer stage', async () => {
  const machine = store()
  const environment = hardwareEnvironment(['nvdec'], gpu)
  const release = vi.fn()
  const kill = vi.fn()
  const failure = vi.fn()
  const children: Child[] = []
  const resolve = inspectionResolver({ store: machine, environment }, {
    spawn() { const child = new Child(); children.push(child); return child },
    kill, failure, reserve: () => release,
  })
  for (const outcome of ['aborted', 'crash', 'ok']) {
    const stage = new AbortController()
    const answer = resolve(request, stage.signal)
    const alias = resolve({ ...request, path: '/home/u/alias.mp4' }, stage.signal)
    await vi.advanceTimersByTimeAsync(0)
    expect(children).toHaveLength(1)
    const child = children.pop()!
    child.emit('message', { type: 'ready' })
    child.emit('message', { type: 'result', verdict: { ok: true, reason: null } })
    if (outcome === 'aborted') {
      stage.abort()
      expect(kill).toHaveBeenCalledWith(child)
      expect(release).not.toHaveBeenCalled()
    }
    child.emit('exit', outcome === 'crash' ? 1 : 0)
    expect((await answer).ok).toBe(outcome === 'ok')
    expect(await alias).toEqual(await answer)
    if (outcome === 'aborted') expect(failure).not.toHaveBeenCalled()
    if (outcome === 'crash') expect(failure).toHaveBeenCalledWith(expect.stringContaining('probe-exited'))
    expect(machine.put).not.toHaveBeenCalled()
  }
})

test('a synchronous native hang leaves the parent responsive and yields software after one kill', async () => {
  const machine = store()
  const environment = hardwareEnvironment(['nvdec'], gpu)
  let entered!: () => void
  const blocked = new Promise<void>(resolve => { entered = resolve })
  let child: ReturnType<typeof spawn> | undefined
  const failure = vi.fn()
  const kill = vi.fn(() => { child!.kill('SIGKILL') })
  const release = vi.fn()
  const resolve = inspectionResolver({ environment, store: machine }, {
    reserve: () => release, kill, failure,
    spawn() {
      const host = spawn(process.execPath, ['-e', `
        process.on('message', () => {
          process.send('blocked')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
        })
        process.send({type:'ready'})
      `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
      child = host
      host.on('message', m => { if (m === 'blocked') entered() })
      return Object.assign(host, { postMessage: (m: object) => host.send(m) })
    },
  })
  try {
    const answer = resolve(request, signal())
    await Promise.race([blocked, answer.then(() => { throw Error('probe did not enter') })])
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(release).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(inspection.probe.timeoutMs)
    expect(kill).toHaveBeenCalledOnce()
    expect(await answer).toMatchObject({ ok: false, lane: null, reason: 'timeout' })
    expect(release).toHaveBeenCalledOnce()
    expect(failure).toHaveBeenCalledWith(expect.stringContaining('timeout'))
    expect(machine.put).not.toHaveBeenCalled()
  } finally { child?.kill('SIGKILL') }
}, 30_000)
