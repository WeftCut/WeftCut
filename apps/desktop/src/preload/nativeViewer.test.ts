import { afterEach, expect, it, vi } from 'vitest'
import type { NativeViewer, ViewerTextureTag } from '../shared/nativeViewer'
import type { SharedTextureImported } from 'electron'
import { connectNativeViewer } from './nativeViewer'

const bridge = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(_name: string, value: NativeViewer) => void>(),
  on: vi.fn(), send: vi.fn(),
}))
vi.mock('electron', () => ({ contextBridge: bridge, ipcRenderer: bridge }))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

function connect() {
  const postMessage = vi.fn()
  vi.stubGlobal('window', { postMessage })
  vi.stubGlobal('crypto', { randomUUID: () => 'viewer' })
  const receive = connectNativeViewer()
  const api = bridge.exposeInMainWorld.mock.lastCall![1]
  const deliver = (name: string, ...args: unknown[]) =>
    bridge.on.mock.calls.find(([channel]) => channel === 'nativeVideo:' + name)![1]({}, ...args)
  const key = api.open('project', 'root')
  deliver('revision', key, 1)
  deliver('ready', key, 1)
  return { api, deliver, key, postMessage, receive }
}

function texture(order: string[], name: string, getVideoFrame = vi.fn(() => ({ close: () => order.push(`${name}:frame-close`) }))) {
  return {
    getVideoFrame,
    release: vi.fn(() => order.push(`${name}:texture-release`)),
  } as unknown as SharedTextureImported
}

function tag(key: string, ticket: number, revision = 1): ViewerTextureTag {
  return { type: 'nativeVideo:picture', key, revision, epoch: 2, positionUs: ticket * 100, ticket }
}

it('reads the imported texture and closes its frame and import before posting the bitmap', async () => {
  const { key, postMessage, receive } = connect()
  const order: string[] = []
  const bitmap = { close: vi.fn() }
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { order.push('bitmap'); return bitmap }))
  const imported = texture(order, 'one')
  await receive(imported, tag(key, 1))
  expect(imported.getVideoFrame).toHaveBeenCalledOnce()
  expect(order).toEqual(['bitmap', 'one:frame-close', 'one:texture-release'])
  expect(postMessage).toHaveBeenCalledWith({ viewerKey: key, epoch: 2, positionUs: 100, bitmap }, '*', [bitmap])
  expect(bridge.send).not.toHaveBeenCalledWith('nativeVideo:release', key, 1)
})

it('closes the frame and releases the import when bitmap creation rejects', async () => {
  const { key, postMessage, receive } = connect()
  const order: string[] = []
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw Error('copy failed') }))
  const imported = texture(order, 'one')
  await receive(imported, tag(key, 1))
  expect(order).toEqual(['one:frame-close', 'one:texture-release'])
  expect(postMessage.mock.calls.some(([message]) => message.bitmap)).toBe(false)
  expect(bridge.send).not.toHaveBeenCalledWith('nativeVideo:release', key, 1)
})

it('releases a texture for another key or an older revision without reading it', async () => {
  const { key, postMessage, receive } = connect()
  const order: string[] = []
  const create = vi.fn()
  vi.stubGlobal('createImageBitmap', create)
  const otherKey = texture(order, 'other-key')
  const oldRevision = texture(order, 'old-revision')
  await receive(otherKey, tag('other-viewer', 1))
  await receive(oldRevision, tag(key, 2, 0))
  expect(otherKey.getVideoFrame).not.toHaveBeenCalled()
  expect(oldRevision.getVideoFrame).not.toHaveBeenCalled()
  expect(otherKey.release).toHaveBeenCalledOnce()
  expect(oldRevision.release).toHaveBeenCalledOnce()
  expect(create).not.toHaveBeenCalled()
  expect(postMessage.mock.calls.some(([message]) => message.bitmap)).toBe(false)
})

it('releases a picture when its view closes before the texture arrives', async () => {
  const { api, key, postMessage, receive } = connect()
  const order: string[] = []
  const create = vi.fn()
  vi.stubGlobal('createImageBitmap', create)
  const imported = texture(order, 'closed-view')
  api.close(key)
  await receive(imported, tag(key, 1))
  expect(imported.getVideoFrame).not.toHaveBeenCalled()
  expect(imported.release).toHaveBeenCalledOnce()
  expect(create).not.toHaveBeenCalled()
  expect(postMessage.mock.calls.some(([message]) => message.bitmap)).toBe(false)
})

it('closes a bitmap and releases its import if the revision changes during the read', async () => {
  const { deliver, key, postMessage, receive } = connect()
  const order: string[] = []
  let finish!: (bitmap: ImageBitmap) => void
  vi.stubGlobal('createImageBitmap', vi.fn(() => new Promise<ImageBitmap>(resolve => { finish = resolve })))
  const imported = texture(order, 'revision-change')
  const bitmap = { close: vi.fn() } as unknown as ImageBitmap
  const reading = receive(imported, tag(key, 1))
  deliver('revision', key, 2)
  finish(bitmap)
  await reading
  expect(order).toEqual(['revision-change:frame-close', 'revision-change:texture-release'])
  expect(bitmap.close).toHaveBeenCalledOnce()
  expect(postMessage.mock.calls.some(([message]) => message.bitmap)).toBe(false)
})

it('releases each overlapping picture import independently', async () => {
  const { key, postMessage, receive } = connect()
  const order: string[] = []
  const finish: ((bitmap: ImageBitmap) => void)[] = []
  vi.stubGlobal('createImageBitmap', vi.fn(() => new Promise<ImageBitmap>(resolve => finish.push(resolve))))
  const first = texture(order, 'first')
  const second = texture(order, 'second')
  const firstRead = receive(first, tag(key, 11))
  const secondRead = receive(second, tag(key, 12))
  const firstBitmap = { close: vi.fn() } as unknown as ImageBitmap
  const secondBitmap = { close: vi.fn() } as unknown as ImageBitmap
  finish[1]!(secondBitmap)
  await secondRead
  expect(order).toEqual(['second:frame-close', 'second:texture-release'])
  finish[0]!(firstBitmap)
  await firstRead
  expect(order).toEqual([
    'second:frame-close', 'second:texture-release',
    'first:frame-close', 'first:texture-release',
  ])
  expect(postMessage.mock.calls.filter(([message]) => message.bitmap)).toHaveLength(2)
})

it('transfers straight RGBA and discards a bitmap superseded by a revision', async () => {
  const { key, deliver, postMessage } = connect()
  vi.stubGlobal('ImageData', class {
    constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
  })
  const bitmap = { close: vi.fn() }
  const create = vi.fn(async () => bitmap)
  vi.stubGlobal('createImageBitmap', create)
  const pixels = new Uint8Array([0, 200, 20, 10, 127, 0]).subarray(1, 5)
  await deliver('picture', key, 1, {
    ticket: 1, epoch: 2, positionUs: 0,
    rgba: { width: 1, height: 1, pixels },
  })
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    data: new Uint8ClampedArray([200, 20, 10, 127]), width: 1, height: 1,
  }), { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' })
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 1)
  const stale = deliver('picture', key, 1, {
    ticket: 2, epoch: 2, positionUs: 0,
    rgba: { width: 1, height: 1, pixels },
  })
  deliver('revision', key, 2)
  await stale
  expect(bridge.send).toHaveBeenCalledWith('nativeVideo:release', key, 2)
  expect(bitmap.close).toHaveBeenCalledOnce()
  expect(postMessage.mock.calls.filter(([message]) => message.bitmap)).toHaveLength(1)
})
