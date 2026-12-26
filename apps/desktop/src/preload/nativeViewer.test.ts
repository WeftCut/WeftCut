import { expect, test, vi } from 'vitest'
import { viewerIpc, type ClockBridge, type PictureIdentity } from '../shared/nativeViewer'
import { createReceiver, installViewer } from './nativeViewer'

function identity(id: number): PictureIdentity {
  return { id: String((1n << 63n) + BigInt(id)), view: '1', revision: '2', epoch: '3', positionUs: '0',
    delivery: 'bytes', width: 1, height: 1 }
}

function install(args: string[]) {
  const ipc = { on: vi.fn(), send: vi.fn(), invoke: vi.fn() }
  const slots = vi.fn()
  const exposeInMainWorld = vi.fn()
  const addEventListener = vi.fn()
  const postMessage = vi.fn()
  vi.stubGlobal('window', { addEventListener, postMessage })
  const receive = installViewer(args, ipc, { exposeInMainWorld }, slots)
  return { receive, slots, ipc, addEventListener, postMessage, exposeInMainWorld,
    bridge: exposeInMainWorld.mock.calls[0]?.[1] as ClockBridge }
}

test('off has no listener or bridge and inspection exposes only a bounded clock', async () => {
  const off = install([])
  expect(off.receive).toBe(off.slots)
  expect(off.ipc.on).not.toHaveBeenCalled()
  expect(off.addEventListener).not.toHaveBeenCalled()
  expect(off.exposeInMainWorld).not.toHaveBeenCalled()
  const { receive, slots, ipc, bridge } = install([viewerIpc.clockArgument])
  expect(receive).toBe(slots)
  expect(bridge.summary).toBeUndefined()
  const gate = deferred<void>()
  ipc.invoke.mockReturnValue(gate.promise)
  function send(sequence: string) {
    bridge.observe({ kind: 'position', view: '1', revision: '1', firstEpoch: '1', root: 'root', pageObservedUs: sequence,
      epoch: '1', playing: true, sequence, audibleUs: sequence })
  }
  send('1')
  send('2')
  send('3')
  expect(ipc.invoke).toHaveBeenCalledOnce()
  gate.resolve()
  await gate.promise
  expect(ipc.invoke.mock.calls.map(([, s]) => s.sequence)).toEqual(['1', '3'])
})

function texture() {
  const frame = { close: vi.fn() }
  return { frame, getVideoFrame: vi.fn(() => frame as unknown as VideoFrame), release: vi.fn() }
}

test('conversions serialize, return the output before delivery and preserve the RGBA view and alpha contract', async () => {
  const gate = deferred<ImageBitmap>()
  const images = [{ close: vi.fn() }, { close: vi.fn() }]
  const convert = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValueOnce(images[1])
  vi.stubGlobal('createImageBitmap', convert)
  vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray) {} })
  const deliver = vi.fn()
  const ack = vi.fn()
  const page = createReceiver(ack, deliver)
  const shared = texture()
  const bytes = Uint8Array.of(0, 255, 0, 255, 128).subarray(1)
  void page.bytes(identity(1), bytes)
  const done = page.texture(shared, identity(3))
  const stale = texture()
  void page.texture(stale, identity(2))
  await Promise.resolve()
  expect(stale.release).toHaveBeenCalledOnce()
  expect(shared.getVideoFrame).not.toHaveBeenCalled()
  expect(ack).not.toHaveBeenCalled()
  gate.resolve(images[0] as unknown as ImageBitmap)
  await done
  const opts = { colorSpaceConversion: 'none', premultiplyAlpha: 'premultiply' }
  expect(convert.mock.calls).toEqual([[{ data: new Uint8ClampedArray(bytes) }, opts], [shared.frame, opts]])
  expect(convert.mock.calls[0][0].data.buffer).toBe(bytes.buffer)
  expect(deliver.mock.calls).toEqual([[identity(1), images[0]], [identity(3), images[1]]])
  expect(ack.mock.calls).toEqual([[identity(1).id]])
  expect(ack).toHaveBeenCalledBefore(deliver)
  expect(shared.frame.close).toHaveBeenCalledBefore(shared.release)
  expect(shared.release.mock.invocationCallOrder[0]).toBeLessThan(deliver.mock.invocationCallOrder[1])
  page.close()
  for (const image of images) expect(image.close).not.toHaveBeenCalled()
  expect(shared.release).toHaveBeenCalledOnce()
})

test('a conversion failure settles both routes and leaves the next conversion usable', async () => {
  const ack = vi.fn()
  const deliver = vi.fn()
  const page = createReceiver(ack, deliver)
  vi.stubGlobal('ImageData', class {})
  const image = { close: vi.fn() }
  vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValueOnce(Error()).mockRejectedValueOnce(Error()).mockResolvedValue(image))
  const failed = texture()
  await page.texture(failed, identity(1))
  await page.bytes(identity(2), new Uint8Array(4))
  await page.texture(texture(), identity(3))
  expect(ack.mock.calls).toEqual([[identity(2).id]])
  expect(failed.frame.close).toHaveBeenCalledOnce()
  expect(failed.release).toHaveBeenCalledOnce()
  expect(deliver.mock.calls).toEqual([[identity(3), image]])
})

test('unload closes in-flight, queued and late imports and leaves unrelated slots alone', async () => {
  const { receive, slots, ipc, bridge, addEventListener } = install([viewerIpc.argument])
  const control = vi.fn()
  const deliver = vi.fn()
  vi.stubGlobal('MessageChannel', class {
    port1 = { postMessage: deliver, close() {} }
    port2 = {}
  })
  const message = ipc.on.mock.calls[0][1]
  message({}, { kind: 'preparing' })
  bridge.connect(control)
  expect(control).toHaveBeenCalledWith({ kind: 'preparing' })
  const gate = deferred<ImageBitmap>()
  vi.stubGlobal('createImageBitmap', () => gate.promise)
  const send = (id: number) => {
    const t = texture()
    receive(t as unknown as Electron.SharedTextureImported, { type: viewerIpc.texture, picture: identity(id) })
    return t
  }
  const active = send(1)
  const queued = send(2)
  message({}, { kind: 'picture', picture: identity(3), bytes: new Uint8Array(4) })
  await Promise.resolve()
  expect(active.getVideoFrame).toHaveBeenCalledOnce()
  addEventListener.mock.calls[0][1]()
  expect(control).toHaveBeenLastCalledWith({ kind: 'clear' })
  const late = send(4)
  const close = vi.fn()
  gate.resolve({ close } as unknown as ImageBitmap)
  await gate.promise
  expect(close).toHaveBeenCalledOnce()
  expect(deliver).not.toHaveBeenCalled()
  expect(active.frame.close).toHaveBeenCalledOnce()
  for (const t of [active, queued, late]) expect(t.release).toHaveBeenCalledOnce()
  expect(ipc.send.mock.calls).toEqual([[viewerIpc.release, identity(3).id]])
  const other = texture() as unknown as Electron.SharedTextureImported
  receive(other, { key: 'other' })
  expect(slots.mock.calls).toEqual([[other, { key: 'other' }]])
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test.for([71, 203, 997])('mixed loans return once across failed copies and unload, seed %i', async seed => {
  let state = seed
  const pick = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state * n / 0x100000000)
  }
  const returns = new Map<string, number>()
  const close = vi.fn()
  const active = new Set<number>()
  let issued = 0
  vi.stubGlobal('ImageData', class {})
  vi.stubGlobal('createImageBitmap', async () => {
    if (!pick(5)) throw Error('conversion')
    const id = ++issued
    active.add(id)
    await Promise.resolve()
    return { close() { if (!active.delete(id)) close() } }
  })
  const settle = (id: string) => returns.set(id, (returns.get(id) ?? 0) + 1)
  let previous = 0n
  let reordered = false
  const page = createReceiver(settle, (p, bitmap) => {
    bitmap.close()
    if (BigInt(p.id) <= previous) reordered = true
    previous = BigInt(p.id)
  })
  const done = []
  const order = Array.from({ length: 100 }, (_, i) => i)
  while (order.length) {
    const p = identity(order.splice(pick(Math.min(4, order.length)), 1)[0]!)
    if (pick(2)) done.push(page.bytes(p, new Uint8Array(4)))
    else done.push(page.texture({ ...texture(), release: () => settle(p.id) }, p))
    if (pick(2)) await Promise.resolve()
    if (order.length === seed % 10) page.close()
  }
  await Promise.all(done)
  expect(issued).toBeGreaterThan(0)
  expect(reordered).toBe(false)
  expect(active.size).toBe(0)
  expect(close).not.toHaveBeenCalled()
  expect(returns).toEqual(new Map(done.map((_, i) => [identity(i).id, 1])))
})

test('the page port transfers a bitmap without retaining its output and gates only the next conversion', async () => {
  vi.useFakeTimers()
  const { ipc, bridge, postMessage } = install([viewerIpc.argument])
  const port = { postMessage: vi.fn(), onmessage: () => {} }
  vi.stubGlobal('MessageChannel', class { port1 = port; port2 = {} })
  const bitmap = { close: vi.fn() }
  const convert = vi.fn().mockResolvedValue(bitmap)
  vi.stubGlobal('ImageData', class {})
  vi.stubGlobal('createImageBitmap', convert)
  bridge.connect(vi.fn())
  expect(postMessage).toHaveBeenCalledWith(viewerIpc.port, '*', [expect.anything()])
  for (const i of [1, 2]) ipc.on.mock.calls[0][1]({}, { kind: 'picture', picture: identity(i), bytes: new Uint8Array(4) })
  await vi.advanceTimersByTimeAsync(0)
  expect(port.postMessage.mock.calls).toEqual([[{ picture: identity(1), bitmap }, [bitmap]]])
  expect(ipc.send.mock.calls).toEqual([[viewerIpc.release, identity(1).id]])
  expect(convert).toHaveBeenCalledOnce()
  port.onmessage()
  await vi.advanceTimersByTimeAsync(0)
  expect(port.postMessage).toHaveBeenCalledTimes(2)
  expect(ipc.send).toHaveBeenLastCalledWith(viewerIpc.release, identity(2).id)
  expect(bitmap.close).not.toHaveBeenCalled()
})

test.each(['unconnected', 'failed transfer'])('preload closes an undeliverable bitmap once on %s', async path => {
  vi.useFakeTimers()
  const { ipc, bridge } = install([viewerIpc.argument])
  const postMessage = vi.fn(() => { throw Error('port closed') })
  vi.stubGlobal('MessageChannel', class { port1 = { postMessage }; port2 = {} })
  const bitmap = { close: vi.fn() }
  vi.stubGlobal('ImageData', class {})
  vi.stubGlobal('createImageBitmap', async () => bitmap)
  if (path === 'failed transfer') bridge.connect(vi.fn())
  ipc.on.mock.calls[0][1]({}, { kind: 'picture', picture: identity(1), bytes: new Uint8Array(4) })
  await vi.advanceTimersByTimeAsync(0)
  expect(postMessage).toHaveBeenCalledTimes(path === 'failed transfer' ? 1 : 0)
  expect(ipc.send.mock.calls).toEqual([[viewerIpc.release, identity(1).id]])
  expect(bitmap.close).toHaveBeenCalledOnce()
})

test.each([
  ['0', 'shared-d3d11'], ['1', 'shared-d3d11'], ['0', 'shared-iosurface'], ['1', 'shared-iosurface'],
] as const)('E2E=%s times only viewer conversions for %s, leaving port and acknowledgement messages unchanged', async (build, delivery) => {
  vi.stubEnv('VITE_WEFTCUT_E2E', build)
  vi.useFakeTimers()
  expect(install([viewerIpc.clockArgument]).bridge).not.toHaveProperty('preloadStages')
  const { bridge, ipc, receive } = install([viewerIpc.argument])
  const now = vi.spyOn(await import('../shared/nativeViewer'), 'pictureNow')
  const port = { postMessage: vi.fn(), onmessage: () => {} }
  vi.stubGlobal('MessageChannel', class { port1 = port; port2 = {} })
  const bitmap = { close: vi.fn() }
  const gate = deferred<ImageBitmap>()
  vi.stubGlobal('ImageData', class { constructor() { vi.advanceTimersByTime(2) } })
  vi.stubGlobal('createImageBitmap', vi.fn().mockReturnValueOnce(gate.promise).mockImplementation(() => {
    vi.advanceTimersByTime(7)
    return Promise.resolve(bitmap)
  }))
  bridge.connect(vi.fn())
  const origin = performance.timeOrigin + performance.now()
  const first = identity(1)
  const shared = { ...identity(3), delivery }
  const stale = { ...shared, id: identity(2).id }
  ipc.on.mock.calls[0][1]({}, { kind: 'picture', picture: first, bytes: new Uint8Array(4) })
  vi.advanceTimersByTime(1)
  await Promise.resolve()
  const t = texture()
  t.getVideoFrame.mockImplementation(() => {
    vi.advanceTimersByTime(4)
    return t.frame as unknown as VideoFrame
  })
  t.release.mockImplementation(() => vi.advanceTimersByTime(1))
  receive(t as unknown as Electron.SharedTextureImported, { type: viewerIpc.texture, picture: shared })
  vi.advanceTimersByTime(3)
  receive(texture() as unknown as Electron.SharedTextureImported, { type: viewerIpc.texture, picture: stale })
  gate.resolve(bitmap as unknown as ImageBitmap)
  await gate.promise
  vi.advanceTimersByTime(5)
  port.onmessage()
  await vi.advanceTimersByTimeAsync(0)
  expect(ipc.send.mock.calls).toStrictEqual([[viewerIpc.release, first.id]])
  expect(port.postMessage.mock.calls).toStrictEqual([first, shared].map(picture => [{ picture, bitmap }, [bitmap]]))
  if (build === '0') {
    expect(bridge).not.toHaveProperty('preloadStages')
    expect(now).not.toHaveBeenCalled()
  } else {
    expect(bridge.preloadStages!()).toStrictEqual({ overwritten: 0, rows: [
      { picture: first, received: origin, dequeued: origin + 1, converting: origin + 3, converted: origin + 6, posted: origin + 6 },
      { picture: shared, received: origin + 3, dequeued: origin + 11, converting: origin + 15,
        converted: origin + 22, posted: origin + 23 },
      { picture: stale, received: origin + 6 },
    ] })
  }
})

test('a fresh record per preload arrival replaces the oldest on every wrap', async () => {
  const { pictureLimit, pictureRing } = await import('../shared/nativeViewer')
  const ring = pictureRing<number>()
  const count = 2 * pictureLimit + 1
  for (let i = 0; i < count; i++) ring.push(i)
  const { rows, overwritten } = ring.snapshot()
  expect(overwritten).toBe(count - pictureLimit)
  expect(rows).toEqual(Array.from({ length: pictureLimit }, (_, i) => overwritten + i))
})

test('only a viewer relays text, independently of clock controls, including a request before page startup', () => {
  const clock = install([viewerIpc.clockArgument]).bridge
  expect(clock.text).toBeUndefined()
  expect(clock.answerText).toBeUndefined()
  const { ipc, bridge, addEventListener } = install([viewerIpc.argument])
  const message = ipc.on.mock.calls[0][1]
  const receive = vi.fn()
  const describe = { kind: 'describe', id: '7', text: { content: 'Frost' } }
  message({}, describe)
  message({}, { kind: 'preparing' })
  message({}, { kind: 'forget', ids: ['6'] })
  bridge.text!(receive)
  expect(receive).toHaveBeenCalledExactlyOnceWith(describe)
  const bake = { kind: 'bake', id: '6', cacheKey: 'dial', ranges: [{ start: 1, end: 4 }] }
  message({}, bake)
  expect(receive).toHaveBeenLastCalledWith(bake)
  const raster = { kind: 'raster', id: '8', description: '7' }
  message({}, raster)
  expect(receive).toHaveBeenLastCalledWith(raster)
  const answer = { kind: 'pixels' as const, id: '8', bytes: Uint8Array.of(1, 2, 3, 4) }
  bridge.answerText!(answer)
  expect(ipc.send).toHaveBeenCalledExactlyOnceWith(viewerIpc.text, answer)
  addEventListener.mock.calls[0][1]()
  bridge.answerText!(answer)
  expect(ipc.send).toHaveBeenCalledOnce()
  const cancelled = install([viewerIpc.argument])
  const deliver = cancelled.ipc.on.mock.calls[0][1]
  deliver({}, describe)
  deliver({}, { kind: 'forget', ids: ['7'] })
  const start = vi.fn()
  cancelled.bridge.text!(start)
  expect(start).not.toHaveBeenCalled()
})
