import { expect, test, vi } from 'vitest'
import { viewerIpc, type PictureIdentity, type ReadPicture } from '../shared/nativeViewer'
import { createReceiver, installViewer } from './nativeViewer'

function identity(id: bigint): PictureIdentity {
  return {
    id: String(id), view: '1', revision: '2', epoch: String(1n << 63n), positionUs: '-5',
    transport: 'planes', width: 2, height: 1,
  }
}

test('without the editor argument the shipped slot receiver is unchanged and no viewer listener or bridge exists', () => {
  const on = vi.fn()
  const slots = vi.fn()
  const exposeInMainWorld = vi.fn()
  const addEventListener = vi.fn()
  vi.stubGlobal('window', { addEventListener })
  const install = (args: string[]) => installViewer(args, { on, send: vi.fn() }, { exposeInMainWorld }, slots)
  expect(install([viewerIpc.testArgument])).toBe(slots)
  expect(on).not.toHaveBeenCalled()
  expect(addEventListener).not.toHaveBeenCalled()
  const receive = install([viewerIpc.argument])
  expect(exposeInMainWorld).not.toHaveBeenCalled()
  const texture = { release: vi.fn() } as unknown as Electron.SharedTextureImported
  const tag = { key: 'slot', slot: 1 }
  receive(texture, tag)
  expect(slots).toHaveBeenCalledWith(texture, tag)
})

test('only the newest delivery survives crossings, clear and document unload', () => {
  const acknowledge = vi.fn()
  const page = createReceiver(acknowledge)
  const base = 1n << 63n
  const offer = (id: bigint) => page.message({
    kind: 'picture', picture: identity(id), bytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
  })
  page.message({ kind: 'open', through: String(base) })
  offer(base)
  offer(base + 1n)
  offer(base + 3n)
  offer(base + 2n)
  page.message({ kind: 'clear', through: String(base + 2n) })
  expect(page.read([[1, 0]])).toEqual({ ...identity(base + 3n), pixels: [[5, 6, 7, 8]] })
  expect(acknowledge.mock.calls).toEqual([0n, 1n, 2n].map(i => [String(base + i)]))
  page.message({ kind: 'clear', through: String(base + 4n) })
  offer(base + 4n)
  expect(page.read([])).toBeNull()
  offer(base + 5n)
  page.close()
  page.close()
  page.message({ kind: 'open', through: String(base + 5n) })
  offer(base + 6n)
  expect(page.read([])).toBeNull()
  expect(acknowledge.mock.calls).toEqual([0n, 1n, 2n, 3n, 4n, 5n, 6n].map(i => [String(base + i)]))
})

test('shared reads close their VideoFrame even on failure and release only the replaced or unloaded import', () => {
  const on = vi.fn()
  const exposeInMainWorld = vi.fn()
  const addEventListener = vi.fn()
  vi.stubGlobal('window', { addEventListener })
  const canvas = { drawImage: vi.fn(), getImageData: vi.fn(() => ({ data: [1, 2, 3, 4] })) }
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return canvas } })
  const slots = vi.fn()
  const receive = installViewer([viewerIpc.argument, viewerIpc.testArgument], { on, send: vi.fn() }, { exposeInMainWorld }, slots)
  const read: ReadPicture = exposeInMainWorld.mock.calls[0][1]
  expect(on).toHaveBeenCalledWith(viewerIpc.message, expect.any(Function))
  on.mock.calls[0][1]({}, { kind: 'open', through: '0' })
  function deliver(id: bigint) {
    const close = vi.fn()
    const texture = { release: vi.fn(), getVideoFrame: vi.fn(() => ({ close })) }
    receive(texture as unknown as Electron.SharedTextureImported, { type: viewerIpc.texture, picture: identity(id) })
    return { close, ...texture }
  }
  const first = deliver(2n)
  expect(first.getVideoFrame).not.toHaveBeenCalled()
  expect(deliver(1n).release).toHaveBeenCalledOnce()
  expect(read([[0, 0]])?.pixels).toEqual([[1, 2, 3, 4]])
  canvas.drawImage.mockImplementationOnce(() => { throw Error('device lost') })
  expect(() => read([[0, 0]])).toThrow('device lost')
  expect(first.close).toHaveBeenCalledTimes(first.getVideoFrame.mock.calls.length)
  expect(first.release).not.toHaveBeenCalled()
  const next = deliver(3n)
  expect(first.release).toHaveBeenCalledOnce()
  expect(slots).not.toHaveBeenCalled()
  expect(addEventListener).toHaveBeenCalledWith('pagehide', expect.any(Function))
  addEventListener.mock.calls[0][1]()
  expect(next.release).toHaveBeenCalledOnce()
  expect(deliver(4n).release).toHaveBeenCalledOnce()
  expect(read([])).toBeNull()
})

test('delivery order survives a seek and an edit that restarts the epoch sequence', () => {
  const acknowledge = vi.fn()
  const page = createReceiver(acknowledge)
  page.message({ kind: 'open', through: '0' })
  const before = identity(1n)
  const seek = { ...identity(3n), epoch: String(BigInt(before.epoch) + 1n), positionUs: '100' }
  const edit = { ...identity(5n), revision: '3' }
  function deliver(picture: PictureIdentity) {
    page.message({ kind: 'picture', picture, bytes: new Uint8Array(8) })
  }
  deliver(before)
  expect(page.read([])).toMatchObject(before)
  expect(acknowledge).not.toHaveBeenCalled()
  deliver(seek)
  deliver({ ...before, id: '2' })
  expect(page.read([])).toMatchObject(seek)
  expect(acknowledge.mock.calls).toEqual([[before.id], ['2']])
  deliver(edit)
  deliver({ ...seek, id: '4' })
  expect(page.read([])).toMatchObject(edit)
  expect(acknowledge.mock.calls).toEqual([[before.id], ['2'], [seek.id], ['4']])
  page.message({ kind: 'clear', through: edit.id })
  expect(page.read([])).toBeNull()
  expect(acknowledge).toHaveBeenLastCalledWith(edit.id)
})
