import { MIB } from '../../../shared/performance-settings'
import { previewDecoderMiB, type PreviewGpuBudgetLease } from '../../previewGpuBudget'
import type { Body } from '../wire'
import type { Lease } from '../worker'
import type { GovernorOptions } from '.'
import { limit, memory, resourceFailure, transaction } from './reservations'

// Session IDs share a namespace across overlapping worker processes.
let session = 0n

type Slot = Body<'Capacity'>['slots'][number]

function validArea(slot: Slot) {
  return slot.codedPixels > 0n && slot.codedPixels === BigInt(slot.width) * BigInt(slot.height)
}

export function decoderLoans(options: GovernorOptions) {
  const { preview } = options
  const live = new WeakMap<Lease, { session: PreviewGpuBudgetLease, storage: 'copy' | 'shared' }>()

  function retained(p: Body<'Planned'>, existing: ReadonlyMap<bigint, Lease>, storage: 'copy' | 'shared') {
    const approved = new Set<bigint>()
    for (const { slot, credit } of p.retained) {
      const loan = existing.get(credit)
      const held = loan && live.get(loan)
      const demand = p.slots[slot]
      if (held && held.storage === storage && demand?.slot === slot && validArea(demand)
        && demand.codedPixels <= BigInt(held.session.codedPixelArea)
        && demand.inputBytes <= BigInt(held.session.bufferLease.bytes)) approved.add(credit)
    }
    return [...approved]
  }

  function capacity(q: Body<'Capacity'>) {
    return transaction<Lease[]>(open => {
      const policy = options.policy()
      if (q.spare && !policy.allowSpare) return limit('refused', 'spare', 1, 0, 0)
      const storage = policy.storage[options.transport]
      const loans: Lease[] = []
      for (const slot of q.slots) {
        if (!validArea(slot)) {
          const { used, max } = preview.snapshot().codedPixelArea
          return limit('area', `Invalid ${slot.width}x${slot.height} area`, slot.codedPixels, used, max)
        }
        const rgba = slot.codedPixels * 4n
        const size = (slot.inputBytes + rgba - 1n) / rgba
        // The pool bound is enforced by the preview authority before allocation.
        const pool = Number(size)
        let result
        try { result = preview.reserveDetailed(`playback-${++session}`, slot, pool) }
        catch (error) { return resourceFailure(options, Number(size * rgba) / MIB, error) }
        if ('reason' in result) {
          return limit(result.reason, `slot ${slot.slot} inputBytes=${slot.inputBytes} ${result.reason}`,
            result.reason === 'bytes' ? size * rgba : result.asked, result.held, result.limit)
        }
        const loan = open()
        loan.hold(() => {
          live.delete(loan)
          preview.release(result)
        }, result, result.bufferLease)
        const denial = memory(options, loan, previewDecoderMiB(result.codedPixelArea, storage))
        if (denial) return denial
        live.set(loan, { session: result, storage })
        loans.push(loan)
      }
      return loans
    })
  }

  return { capacity, retained }
}
