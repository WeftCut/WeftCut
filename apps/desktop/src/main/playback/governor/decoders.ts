import { MIB } from '../../../shared/performance-settings'
import { previewDecoderMiB } from '../../previewGpuBudget'
import type { Body } from '../wire'
import type { Lease } from '../worker'
import type { GovernorOptions } from '.'
import { gpu, limit, memory, resourceFailure, transaction, type Holdings, type Reservation } from './reservations'

// Session IDs share a namespace across overlapping worker processes.
let session = 0n

type Slot = Body<'Capacity'>['slots'][number]

function validArea(slot: Slot) {
  return slot.codedPixels > 0n && slot.codedPixels === BigInt(slot.width) * BigInt(slot.height)
}

export function decoderLoans(options: GovernorOptions) {
  const { preview } = options
  const live = new WeakMap<Lease, Holdings>()

  function retained(p: Body<'Planned'>, existing: ReadonlyMap<bigint, Lease>, storage: 'copy' | 'shared') {
    const approved = new Set<bigint>()
    for (const { slot, credit } of p.retained) {
      const loan = existing.get(credit)
      const held = loan && live.get(loan)
      const demand = p.slots[slot]
      if (held?.buffer && held.decoder?.storage === storage && demand?.slot === slot && validArea(demand)
        && demand.codedPixels <= BigInt(held.decoder.area)
        && demand.inputBytes <= BigInt(held.buffer.bytes)) approved.add(credit)
    }
    return [...approved]
  }

  function pool(loan: Reservation, slot: Slot, storage: 'copy' | 'shared') {
    const shared = options.transport === 'shared-d3d11'
    if (!validArea(slot)) {
      const detail = `Invalid ${slot.width}x${slot.height} area`
      if (!shared) return { reason: 'refused' as const, detail }
      const { used, max } = preview.snapshot().codedPixelArea
      return limit('area', detail, slot.codedPixels, used, max)
    }
    const rgba = slot.codedPixels * 4n
    const size = (slot.inputBytes + rgba - 1n) / rgba
    const bytes = size * rgba
    if (!shared) {
      if (!bytes) return { reason: 'refused' as const, detail: `Empty input pool for slot ${slot.slot}` }
      loan.held.decoder = { area: Number(slot.codedPixels), storage }
      return gpu(options, loan, bytes)
    }
    let result
    try { result = preview.reserveDetailed(`playback-${++session}`, slot, Number(size)) }
    catch (error) { return resourceFailure(options, Number(bytes) / MIB, error) }
    if ('reason' in result) {
      return limit(result.reason, `slot ${slot.slot} inputBytes=${slot.inputBytes} ${result.reason}`,
        result.reason === 'bytes' ? bytes : result.asked, result.held, result.limit)
    }
    loan.held.decoder = { area: result.codedPixelArea, storage, session: result }
    loan.pool(result.bufferLease, () => preview.release(result))
  }

  function capacity(q: Body<'Capacity'>) {
    return transaction<Lease[]>(options, open => {
      const policy = options.policy()
      if (q.spare && !policy.allowSpare) return limit('refused', 'spare', 1, 0, 0)
      const storage = policy.storage[options.transport]
      const loans: Lease[] = []
      for (const slot of q.slots) {
        const loan = open()
        const denial = pool(loan, slot, storage)
          ?? memory(options, loan, previewDecoderMiB(Number(slot.codedPixels), storage))
        if (denial) return denial
        live.set(loan, loan.held)
        loan.hold(() => live.delete(loan))
        loans.push(loan)
      }
      return loans
    })
  }

  return { capacity, retained }
}
