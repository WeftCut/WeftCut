import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { posix } from 'node:path'

interface Channel {
  accept(pid: number): void
  close(): void
}
interface Pool {
  handles(): Buffer[]
  send(channel: Channel, reservations: bigint[]): void
  close(): void
}
interface Addon {
  Channel: new (name: string) => Channel
  Surfaces: new (width: number, height: number, count: number) => Pool
}

export function openSurfaces(binary: string, load: (file: string) => Addon = createRequire(import.meta.url)) {
  const { Channel, Surfaces } = load(posix.join(posix.dirname(binary), 'weftcut-iosurface.node'))
  if (typeof Surfaces !== 'function') throw Error('missing IOSurface allocator')
  const name = 'com.weftcut.viewer.' + randomUUID()
  const channel = new Channel(name)
  return {
    name,
    accept: (pid: number) => channel.accept(pid),
    close: () => channel.close(),
    allocate(width: number, height: number, count: number) {
      const pool = new Surfaces(width, height, count)
      try {
        const handles = pool.handles()
        if (handles.length !== count || handles.some(h => h.length !== 8 || !h.readBigUInt64LE())) {
          throw Error('invalid IOSurface references')
        }
        return { handles, send: (ids: bigint[]) => pool.send(channel, ids), close: () => pool.close() }
      } catch (error) {
        pool.close()
        throw error
      }
    },
  }
}

export type SurfaceChannel = ReturnType<typeof openSurfaces>
