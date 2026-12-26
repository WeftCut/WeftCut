import type { ResourceStatus } from '../../../shared/resource-policy'
import type { GpuBufferBudget } from '../../gpuBufferBudget'
import type { PreviewGpuBudgetController } from '../../previewGpuBudget'
import type { Body } from '../wire'
import type { Denial, Governor, Grant, Lease, Outputs } from '../worker'
import { sharedHeadroom } from './hardware'
import { decoderLoans } from './decoders'
import { gpu, limit, memoryBytes, subscribe, transaction, type Holdings, type Wake } from './reservations'

export { denialAmounts, type Amounts, type Holdings, type Wake } from './reservations'

type Quote = Body<'Planned'>

/** Called after charging the set. Return fresh worker-compatible storage
 * or a denial after clearing any partial allocation. */
export interface OutputProvider {
  readonly kind: Outputs['kind']
  acquire(quote: Quote, count: number): Outputs | Denial
}

export const inspectionOutputs: OutputProvider = {
  kind: 'inspection',
  acquire: () => ({ kind: 'inspection', lease: { release() {} } }),
}

export interface GovernorOptions {
  /** The preview authority must draw from this same shared buffer budget. */
  preview: PreviewGpuBudgetController
  buffers: GpuBufferBudget
  /** Supply reserveResources, resourceSnapshot and the current work_mib. */
  resources: {
    reserve(threads: number, memoryMiB: number): () => void
    snapshot(): Pick<ResourceStatus, 'reserved_mib' | 'holders'>
    onRelease(notify: () => void): () => void
    limitMiB(): number
  }
  /** Match the worker launch. Capacity questions omit the delivery. */
  delivery: Quote['delivery']
  outputs: OutputProvider
  /** Record committed charges until the last release in this reservation. */
  track?(held: Holdings): (() => void) | undefined
  /** Filter returns by owner before coalescing notifications. */
  wakes?(lease: object, buffer?: object): boolean
  /** Read current policy for every question. The owner and active limits
   * are maxima. Enabling preparation permits one additional owner thread. */
  policy(): {
    decoderThreads: number
    softwareThreads: number
    maxActiveDecoders: number
    allowSpare: boolean
    /** Inspection has one synchronous destination on the worker wire. */
    outputCount: number
  }
}

export interface DesktopGovernor extends Governor {
  /** Subscribe before attempting admission. Recheck on a coalesced microtask
   * after a release. Enable ledger notifications only for a denied view. */
  onRelease(notify: (cause: Wake) => void): ReturnType<typeof subscribe>
}

export function createDesktopGovernor(options: GovernorOptions): DesktopGovernor {
  const decoders = decoderLoans(options)
  const provider = options.outputs

  function plan(p: Quote, existing: ReadonlyMap<bigint, Lease>) {
    return transaction<Grant>(options, open => {
      const policy = options.policy()
      const slots = p.slots.length
      const count = policy.outputCount
      const max = provider.kind === 'inspection' ? 1 : 0xffff
      if (!Number.isSafeInteger(count) || count < 1 || count > max) {
        return limit('refused', 'output count', count, 0, max)
      }
      if (p.delivery !== options.delivery) {
        return { reason: 'refused', detail: `Expected ${options.delivery}, got ${p.delivery}` }
      }
      const shared = sharedHeadroom(p, options.preview)
      if ('reason' in shared) return shared
      for (const name of ['decoderThreads', 'maxActiveDecoders'] as const) {
        const ceiling = policy[name]
        if (slots && (!Number.isSafeInteger(ceiling) || ceiling < 1)) return limit('threads', name, 1, 0, ceiling)
      }
      const retainedCredits = decoders.retained(p, existing, shared.headroom)
      const fixed = open()
      const set = open()
      const bytes = p.outputBytes * BigInt(count)
      // Byte delivery has a worker packet and a distinct writable destination in main.
      const denial = gpu(options, fixed, p.sceneBytes + p.targetBytes)
        ?? memoryBytes(options, fixed, p.readbackBytes)
        ?? gpu(options, set, bytes)
        ?? (provider.kind === 'bytes' ? memoryBytes(options, set, bytes * 2n) : undefined)
      if (denial) return denial

      let outputs: Outputs | Denial
      try { outputs = provider.acquire(p, count) }
      catch (error) {
        return limit('refused', `Output allocation failed (${String(error)})`, count, 0, max)
      }
      if ('reason' in outputs) return outputs
      const storage = outputs.lease
      set.hold(() => storage.release())
      const actual = outputs.kind === 'bytes' ? outputs.views.length : outputs.kind === 'shared-d3d11' ? outputs.handles.length
        : outputs.kind === 'shared-iosurface' ? outputs.count : 1
      if (outputs.kind !== provider.kind || actual !== count) {
        return limit('refused', `Expected ${provider.kind}, got ${outputs.kind}`, count, 0, actual)
      }
      return {
        fixed, outputs: { ...outputs, lease: set }, retainedCredits,
        softwareThreads: policy.softwareThreads,
        decoderThreads: slots ? Math.min(slots, policy.decoderThreads) : 0,
        maxActiveDecoders: slots ? Math.min(slots, policy.maxActiveDecoders) : 0,
        allowSpare: slots > 0 && policy.allowSpare && p.preparationPossible,
      }
    })
  }
  return { plan, capacity: decoders.capacity, onRelease: notify => subscribe(options, notify) }
}
