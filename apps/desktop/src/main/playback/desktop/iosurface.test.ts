import { expect, test, vi } from 'vitest'
import { openSurfaces } from './iosurface'

test('fresh per-launch bootstrap names and independent CF lifetimes are bound to the sibling addon', () => {
  const accept = vi.fn()
  const close = vi.fn()
  const release = vi.fn()
  const send = vi.fn()
  const handle = Buffer.alloc(8, 7)
  class Channel {
    constructor(readonly name: string) {}
    accept = accept
    close = close
  }
  class Surfaces {
    handles = () => [handle]
    send = send
    close = release
  }
  const load = vi.fn(() => ({ Channel, Surfaces }))
  const open = () => openSurfaces('/app/native/target/release/weftcut-video-host', load)
  const a = open()
  const b = open()
  expect(load).toHaveBeenCalledWith('/app/native/target/release/weftcut-iosurface.node')
  expect(a.name).not.toBe(b.name)
  a.accept(42)
  expect(accept).toHaveBeenCalledExactlyOnceWith(42)
  const pool = a.allocate(32, 16, 1)
  expect(pool.handles).toEqual([handle])
  pool.send([1n])
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ name: a.name }), [1n])
  a.close()
  expect(close).toHaveBeenCalledOnce()
  expect(release).not.toHaveBeenCalled()
  pool.close()
  expect(release).toHaveBeenCalledOnce()
  expect(() => b.allocate(32, 16, 2)).toThrow('invalid IOSurface')
  handle.fill(0)
  expect(() => b.allocate(32, 16, 1)).toThrow('invalid IOSurface')
  expect(release).toHaveBeenCalledTimes(3)
  b.close()
})

test('a missing allocator is refused before registering a channel', () => {
  const Channel = vi.fn()
  const load = () => ({ Channel }) as unknown as ReturnType<NonNullable<Parameters<typeof openSurfaces>[1]>>
  expect(() => openSurfaces('/app/worker', load)).toThrow('missing IOSurface allocator')
  expect(Channel).not.toHaveBeenCalled()
})

test('an oversized reference cannot be truncated into a pointer for Electron', () => {
  const close = vi.fn()
  class Channel { accept = vi.fn(); close = vi.fn() }
  class Surfaces {
    handles = () => [Buffer.alloc(9, 1)]
    send = vi.fn()
    close = close
  }
  const channel = openSurfaces('/app/worker', () => ({ Channel, Surfaces }))
  expect(() => channel.allocate(8, 8, 1)).toThrow('invalid IOSurface')
  expect(close).toHaveBeenCalledOnce()
  channel.close()
})
