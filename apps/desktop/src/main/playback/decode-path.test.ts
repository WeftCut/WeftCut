import { expect, it, vi } from 'vitest'
import { resolveHwLane, type DecodeCapabilityStore } from '../decode-capability'
import { decodePathForSource, type EngineTransport } from './decode-path'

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
const h264 = { codec: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080 }

it('names an ineligible class as software without probing a hardware lane', async () => {
  const { probes, resolveHardware, resolverCalls } = harness()
  await expect(decodePathForSource('/mpeg.mpg', { ...h264, codec: 'mpeg2video' }, 'shared-texture', resolveHardware, signal()))
    .resolves.toEqual({ lane: 'sw' })
  expect(probes).not.toHaveBeenCalled()
  expect(resolverCalls).toHaveBeenCalledOnce()
})

it('names a source with no codec as software without resolving hardware', async () => {
  const { probes, resolveHardware, resolverCalls } = harness()
  await expect(decodePathForSource('/unknown', { width: 1920, height: 1080 }, 'shared-texture', resolveHardware, signal()))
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
  await expect(decodePathForSource('/clip.mp4', h264, 'planes', resolver, signal()))
    .resolves.toEqual({ lane: 'vaapi', device: '/dev/dri/renderD128' })
})

it('names software when the resolved lane is not carried by the worker transport', async () => {
  const { probes, resolveHardware, resolverCalls } = harness(['d3d11va'])
  const transport: EngineTransport = 'planes'
  await expect(decodePathForSource('/clip.mp4', h264, transport, resolveHardware, signal()))
    .resolves.toEqual({ lane: 'sw' })
  expect(probes).toHaveBeenCalled()
  expect(resolverCalls).toHaveBeenCalledOnce()
})

it('does not pass an unparsed class to the hardware resolver', async () => {
  const resolver = vi.fn(async () => ({ lane: 'd3d11va' as const, device: null, ok: true, reason: null }))
  await expect(decodePathForSource('/bad', { ...h264, codec: '::' }, 'shared-texture', resolver, signal()))
    .resolves.toEqual({ lane: 'sw' })
  expect(resolver).not.toHaveBeenCalled()
})

it('ends the staging wait when its signal aborts', async () => {
  const pending = new Promise<never>(() => {})
  const controller = new AbortController()
  const waiting = decodePathForSource('/clip.mp4', h264, 'planes', () => pending, controller.signal)
  controller.abort(new Error('stage superseded'))
  await expect(waiting).rejects.toThrow('stage superseded')
})
