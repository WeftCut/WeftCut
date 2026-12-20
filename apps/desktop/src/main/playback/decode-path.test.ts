import { expect, it, vi } from 'vitest'
import { resolveHwLane, type DecodeCapabilityStore } from '../decode-capability'
import { DecodePathMemory, type EngineTransport, type ResolveHardware } from './decode-path'
import type { MediaVideoMetadata } from '../state/model'

function harness(lanes: string[] = ['d3d11va']) {
  const probes = vi.fn(() => ({ ok: true, reason: null }))
  const resolverCalls = vi.fn()
  const store: DecodeCapabilityStore = {
    get: () => null,
    put: vi.fn(),
  }
  const resolveHardware = (request: { path: string; classKey: string }) => {
    resolverCalls(request)
    return resolveHwLane({
      lanes,
      store,
      classKey: request.classKey,
      envKey: async () => 'machine',
      devices: () => [null],
      probe: probes,
    })
  }
  return { probes, store, resolveHardware, resolverCalls }
}

const signal = () => new AbortController().signal
const named = (path: string, metadata: MediaVideoMetadata | null, transport: EngineTransport, resolveHardware: ResolveHardware, abort: AbortSignal) =>
  new DecodePathMemory().resolve(path, 'v1', metadata, transport, resolveHardware, abort)
const h264 = { codec: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080 }

it('names an ineligible class as software without probing a hardware lane', async () => {
  const { probes, resolveHardware, resolverCalls } = harness()
  await expect(named('/mpeg.mpg', { ...h264, codec: 'mpeg2video' }, 'shared-texture', resolveHardware, signal()))
    .resolves.toEqual({ lane: 'sw' })
  expect(probes).not.toHaveBeenCalled()
  expect(resolverCalls).toHaveBeenCalledOnce()
})

it('names a source with no codec as software without resolving hardware', async () => {
  const { probes, resolveHardware, resolverCalls } = harness()
  await expect(named('/unknown', { width: 1920, height: 1080 }, 'shared-texture', resolveHardware, signal()))
    .resolves.toEqual({ lane: 'sw' })
  expect(probes).not.toHaveBeenCalled()
  expect(resolverCalls).not.toHaveBeenCalled()
})

it('names the passing lane and its device when the worker transport carries it', async () => {
  const resolver = async (request: { path: string; classKey: string }) => resolveHwLane({
    lanes: ['vaapi'], store: { get: () => null, put: vi.fn() }, classKey: request.classKey,
    envKey: async () => 'machine', devices: () => ['/dev/dri/renderD128'],
    probe: () => ({ ok: true, reason: null }),
  })
  await expect(named('/clip.mp4', h264, 'planes', resolver, signal()))
    .resolves.toEqual({ lane: 'vaapi', device: '/dev/dri/renderD128' })
})

it('names software when the resolved lane is not carried by the worker transport', async () => {
  const { probes, resolveHardware, resolverCalls } = harness(['d3d11va'])
  const transport: EngineTransport = 'planes'
  await expect(named('/clip.mp4', h264, transport, resolveHardware, signal()))
    .resolves.toEqual({ lane: 'sw' })
  expect(probes).toHaveBeenCalled()
  expect(resolverCalls).toHaveBeenCalledOnce()
})

it('does not pass an unparsed class to the hardware resolver', async () => {
  const resolver = vi.fn(async () => ({ lane: 'd3d11va' as const, device: null, ok: true, reason: null }))
  await expect(named('/bad', { ...h264, codec: '::' }, 'shared-texture', resolver, signal()))
    .resolves.toEqual({ lane: 'sw' })
  expect(resolver).not.toHaveBeenCalled()
})

it('ends the staging wait when its signal aborts', async () => {
  const pending = new Promise<never>(() => {})
  const controller = new AbortController()
  const waiting = named('/clip.mp4', h264, 'planes', () => pending, controller.signal)
  controller.abort(new Error('stage superseded'))
  await expect(waiting).rejects.toThrow('stage superseded')
})

it('remembers the first resolver answer per path and version, and asks again for a new version', async () => {
  const { probes, resolveHardware, resolverCalls } = harness()
  const memory = new DecodePathMemory()
  const choose = (version: string) => memory.resolve('/same', version, h264, 'planes', resolveHardware, signal())
  await expect(choose('one')).resolves.toEqual({ lane: 'sw' })
  await choose('one')
  expect(resolverCalls).toHaveBeenCalledOnce()
  await choose('two')
  expect(resolverCalls).toHaveBeenCalledTimes(2)
  expect(probes).toHaveBeenCalledTimes(2)
})

it('records a hardware failure as software for only that source key without writing the capability store', async () => {
  const { probes, resolveHardware, resolverCalls, store } = harness(['nvdec'])
  const memory = new DecodePathMemory()
  const resolve = (path: string, version = 'one') => memory.resolve(path, version, h264, 'planes', resolveHardware, signal())
  await expect(resolve('/first')).resolves.toEqual({ lane: 'nvdec' })
  await expect(resolve('/other')).resolves.toEqual({ lane: 'nvdec' })
  const writes = vi.mocked(store.put).mock.calls.length
  memory.failed({ path: '/first', version: 'one', decodePath: { lane: 'nvdec' }, message: 'failed' })
  await expect(resolve('/first')).resolves.toEqual({ lane: 'sw' })
  await expect(resolve('/other')).resolves.toEqual({ lane: 'nvdec' })
  expect(store.put).toHaveBeenCalledTimes(writes)
  expect(resolverCalls).toHaveBeenCalledTimes(2)
  expect(probes).toHaveBeenCalledTimes(2)
})

it('asks again after a probe that could not run, and keeps the answer once one does', async () => {
  const verdicts = [{ ok: false, reason: 'resource-busy', cacheable: false }, { ok: true, reason: null }]
  const probes = vi.fn(() => verdicts.shift()!)
  const store: DecodeCapabilityStore = { get: () => null, put: vi.fn() }
  const resolveHardware = (request: { path: string; classKey: string }) => resolveHwLane({
    lanes: ['nvdec'], store, classKey: request.classKey,
    envKey: async () => 'machine', devices: () => [null], probe: probes })
  const memory = new DecodePathMemory()
  const name = () => memory.resolve('/busy', 'one', h264, 'planes', resolveHardware, signal())
  await expect(name()).resolves.toEqual({ lane: 'sw' })
  await expect(name()).resolves.toEqual({ lane: 'nvdec' })
  await expect(name()).resolves.toEqual({ lane: 'nvdec' })
  expect(probes).toHaveBeenCalledTimes(2)
})

it('asks the resolver again for a file it refused, and says why only once', async () => {
  const { resolveHardware, resolverCalls } = harness()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const memory = new DecodePathMemory()
  const name = () => memory.resolve('/mpeg.mpg', 'one', { ...h264, codec: 'mpeg2video' }, 'shared-texture', resolveHardware, signal())
  await expect(name()).resolves.toEqual({ lane: 'sw' })
  await expect(name()).resolves.toEqual({ lane: 'sw' })
  expect(resolverCalls).toHaveBeenCalledTimes(2)
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0]![0]).toContain('/mpeg.mpg')
  warn.mockRestore()
})
