import { trackSharedOutput, type SlotTexture } from '../../frameCarrier/sharedTextureImport'
import type { MotifNativeGpu, MotifPool } from '../../motif/native'
import type { OutputProvider } from '../governor'
import type { Body } from '../wire'
import type { Denial, Launch, Outputs } from '../worker'
import type { SurfaceChannel } from './iosurface'
import { viewer } from './policy'

export interface Device {
  gpu: Pick<MotifNativeGpu, 'openPool'> | null
  luid: string | null
}

export interface Generation {
  width: number
  height: number
  outputSet?: bigint
  textures: SlotTexture[]
  imports?: ReturnType<typeof trackSharedOutput>
  retired: boolean
}

type Quote = Body<'Planned'>

function bytes({ outputBytes }: Quote, count: number, release: () => void): Outputs | Denial {
  if (outputBytes > viewer.maxPayloadBytes) {
    return { reason: 'refused', detail: `RGBA8 payload asked=${outputBytes} limit=${viewer.maxPayloadBytes}` }
  }
  const views = Array.from({ length: count }, () => new Uint8Array(Number(outputBytes)))
  return { kind: 'bytes', views, lease: { release } }
}

function d3d(device: Device, quote: Quote, count: number, set: Generation, release: () => void): Outputs | Denial {
  const { adapterLuid, width, height } = quote
  if (!adapterLuid || !device.luid || adapterLuid !== device.luid) {
    return { reason: 'refused', detail: 'Missing or mismatched D3D11 adapter' }
  }
  if (!device.gpu) return { reason: 'refused', detail: 'D3D11 pool unavailable' }
  const pools: MotifPool[] = []
  const handles: bigint[] = []
  function close() {
    for (const pool of pools) {
      try { pool.close() } catch { console.warn('[native-video] D3D11 pool close failed') }
    }
  }
  try {
    for (let i = 0; i < count; ++i) {
      const pool = device.gpu.openPool({ use: 'copy', format: 'rgba', width, height })
      pools.push(pool)
      const handle = pool.handle()
      const value = handle.length === 8 ? handle.readBigUInt64LE() : 0n
      // HandleOwner::duplicate rejects tagged aliases and pseudo-handles.
      if (!value || value > 0x7fffffffn || (value & 3n) || handles.includes(value)) throw Error('Invalid NT handle')
      handles.push(value)
      set.textures.push({ width, height, handle, format: 'rgba' })
    }
  } catch {
    close()
    return { reason: 'refused', detail: 'D3D11 pool or NT handle unavailable' }
  }
  set.imports = trackSharedOutput(() => { close(); release() })
  return { kind: 'shared-d3d11', ownerPid: process.pid, adapterLuid, handles, lease: { release: set.imports.releaseWorker } }
}

export type OutputRoute = Exclude<Launch['delivery'], 'shared-iosurface'> | SurfaceChannel

export function outputProvider(route: OutputRoute, device: Device, live: Set<Generation>) {
  // Session and actual output set numbers are unique only within a launch.
  const sessions = new Map<bigint, Generation>()
  const provider: OutputProvider = {
    kind: typeof route === 'string' ? route : 'shared-iosurface',
    acquire(quote, count) {
      if (live.size >= viewer.sets) {
        return { reason: 'resource', detail: `Viewer sets asked=1 held=${live.size} limit=${viewer.sets}` }
      }
      const { scope: { session }, width, height } = quote
      const set: Generation = { width, height, textures: [], retired: false }
      function release() {
        sessions.delete(session)
        live.delete(set)
      }
      let result: Outputs | Denial
      if (typeof route !== 'string') {
        const pool = route.allocate(width, height, count)
        set.textures = pool.handles.map(handle => ({ width, height, handle, format: 'rgba' }))
        set.imports = trackSharedOutput(() => { pool.close(); release() })
        result = { kind: 'shared-iosurface', count: pool.handles.length, send: pool.send, lease: { release: set.imports.releaseWorker } }
      } else result = route === 'bytes' ? bytes(quote, count, release) : d3d(device, quote, count, set, release)
      if (!('reason' in result)) {
        sessions.set(session, set)
        live.add(set)
      }
      return result
    },
  }
  return { provider, sessions }
}
