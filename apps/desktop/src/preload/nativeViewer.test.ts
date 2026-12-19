import { afterEach, expect, it, vi } from 'vitest'
import type { NativeViewer } from '../shared/nativeViewer'
import type { SlotReader } from './slotReader'
import { connectNativeViewer } from './nativeViewer'

const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(_name: string, value: NativeViewer) => void>(),
  on: vi.fn(), send: vi.fn(), complete: vi.fn(),
}))
vi.mock('electron', () => ({ contextBridge: bridge, ipcRenderer: bridge }))
vi.mock('./motifReadBarrier', () => ({
  MotifReadBarrier: class { complete = bridge.complete },
}))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it('grants another write only after copy completion and discards a read across revision replacement', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('window', { postMessage })
  vi.stubGlobal('crypto', { randomUUID: () => 'viewer' })
  const bitmap = { close: vi.fn() }
  const reader = { read: vi.fn(async () => ({ bitmap })), drop: vi.fn() }
  const proofs: (() => void)[] = []
  bridge.complete.mockImplementation(() => new Promise(resolve => proofs.push(() => resolve(bitmap))))
  connectNativeViewer(reader as unknown as SlotReader)
  const api = bridge.exposeInMainWorld.mock.lastCall![1]
  const key = api.open('project', 'root')
  const deliver = (name: string, ...args: unknown[]) =>
    bridge.on.mock.calls.find(([channel]) => channel === 'nativeVideo:' + name)![1]({}, ...args)
  deliver('revision', key, 1)
  deliver('ready', key, 1)
  const first = deliver('picture', key, 'tag', 1, { ticket: 1, epoch: 1, positionUs: 0, slot: 2 })
  await vi.waitFor(() => expect(proofs).toHaveLength(1))
  expect(reader.read).toHaveBeenCalledWith('tag', 2)
  api.observe(key, { epoch: 1, audibleUs: 0, playing: true, leadUs: 1 })
  expect(bridge.send).not.toHaveBeenCalledWith('nativeVideo:release', key, 1)
  proofs[0]!()
  await first
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 1)
  const next = deliver('picture', key, 'tag', 1, { ticket: 2, epoch: 1, positionUs: 0 })
  await vi.waitFor(() => expect(proofs).toHaveLength(2))
  deliver('revision', key, 2)
  proofs[1]!()
  await next
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 2)
  expect(bitmap.close).toHaveBeenCalledOnce()
  api.close(key)
  deliver('drop', 'tag')
  expect(reader.drop).toHaveBeenCalledWith('tag')
  expect(postMessage.mock.calls.filter(([msg]) => msg.bitmap)).toHaveLength(1)
})

it('reads shared pictures from their named slots and releases each overlapping ticket', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('window', { postMessage })
  vi.stubGlobal('crypto', { randomUUID: () => 'viewer' })
  const bitmaps = [{ close: vi.fn() }, { close: vi.fn() }]
  const reader = { read: vi.fn(async (_key: string, slot: number) => ({ bitmap: bitmaps[slot === 2 ? 0 : 1]! })), drop: vi.fn() }
  const proofs: (() => void)[] = []
  bridge.complete.mockImplementation((bitmap: unknown) => new Promise(resolve => proofs.push(() => resolve(bitmap))))
  connectNativeViewer(reader as unknown as SlotReader)
  const key = bridge.exposeInMainWorld.mock.lastCall![1].open('project', 'root')
  const deliver = (name: string, ...args: unknown[]) =>
    bridge.on.mock.calls.find(([channel]) => channel === 'nativeVideo:' + name)![1]({}, key, ...args)
  deliver('revision', 1)
  deliver('ready', 1)
  const first = deliver('picture', 'tag', 1, { ticket: 11, epoch: 1, positionUs: 0, slot: 2 })
  const second = deliver('picture', 'tag', 1, { ticket: 12, epoch: 1, positionUs: 16_667, slot: 0 })
  await vi.waitFor(() => expect(proofs).toHaveLength(2))
  expect(reader.read.mock.calls).toEqual([['tag', 2], ['tag', 0]])

  proofs[1]!()
  await second
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 12)
  expect(bridge.send).not.toHaveBeenCalledWith('nativeVideo:release', key, 11)
  proofs[0]!()
  await first
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 11)
})

it('transfers straight RGBA without a shared slot and discards a stale bitmap after conversion', async () => {
  const postMessage = vi.fn()
  vi.stubGlobal('window', { postMessage })
  vi.stubGlobal('crypto', { randomUUID: () => 'viewer' })
  vi.stubGlobal('ImageData', class {
    constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
  })
  const bitmap = { close: vi.fn() }
  const create = vi.fn(async () => bitmap)
  vi.stubGlobal('createImageBitmap', create)
  const reader = { read: vi.fn() }
  connectNativeViewer(reader as unknown as SlotReader)
  const key = bridge.exposeInMainWorld.mock.lastCall![1].open('project', 'root')
  const deliver = (name: string, ...args: unknown[]) =>
    bridge.on.mock.calls.find(([channel]) => channel === 'nativeVideo:' + name)![1]({}, key, ...args)
  deliver('revision', 1)
  const pixels = new Uint8Array([0, 200, 20, 10, 127, 0]).subarray(1, 5)
  const rgba = { width: 1, height: 1, pixels }
  await deliver('picture', 'tag', 1, { ticket: 1, epoch: 2, positionUs: 0, rgba })
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    data: new Uint8ClampedArray([200, 20, 10, 127]), width: 1, height: 1,
  }), { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' })
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 1)
  const stale = deliver('picture', 'tag', 1, { ticket: 2, epoch: 2, positionUs: 0, rgba })
  deliver('revision', 2)
  await stale
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 2)
  expect(bitmap.close).toHaveBeenCalledOnce()
  expect(postMessage.mock.calls.filter(([msg]) => msg.bitmap)).toHaveLength(1)
  expect(reader.read).not.toHaveBeenCalled()
  expect(bridge.complete).not.toHaveBeenCalled()
})
