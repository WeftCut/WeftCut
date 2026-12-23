import { vi } from 'vitest'
import type { MotifPool } from '../../../motif/native'
import { plan } from '../../worker/testing/scripted'

export function device() {
  const pools: { handle: Buffer, close: ReturnType<typeof vi.fn> }[] = []
  const openPool = vi.fn(() => {
    const handle = Buffer.alloc(8)
    handle.writeBigUInt64LE(BigInt(pools.length + 1) * 4n)
    const close = vi.fn()
    pools.push({ handle, close })
    return { handle: () => handle, close, copy: vi.fn(), upload: vi.fn() } satisfies MotifPool
  })
  return { pools, gpu: { openPool }, luid: plan.adapterLuid }
}
