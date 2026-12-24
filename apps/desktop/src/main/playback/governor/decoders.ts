import { MIB } from '../../../shared/performance-settings'
import { previewDecoderMiB } from '../../previewGpuBudget'
import type { Body } from '../wire'
import type { Lease } from '../worker'
import type { GovernorOptions } from '.'
import { gpu, limit, memory, resourceFailure, transaction, type Holdings, type Reservation } from './reservations'

// Session IDs share a namespace across overlapping worker processes.
let session = 0n

type Slot = Body<'Capacity'>['slots'][number]

function storageFor(slot: Slot) {
  return slot.sourceKind === 'd3d11' ? 'shared' : 'copy'
}

function validArea(slot: Slot) {
  return slot.codedPixels > 0n && slot.codedPixels === BigInt(slot.width) * BigInt(slot.height)
}

export function decoderLoans(options: GovernorOptions) {
  const { preview } = options
  const live = new WeakMap<Lease, Holdings>()

  function retained(p: Body<'Planned'>, existing: ReadonlyMap<bigint, Lease>, headroom: number) {
    const approved = new Set<bigint>()
    for (const { slot, credit } of p.retained) {
      const loan = existing.get(credit)
      const held = loan && live.get(loan)
      const demand = p.slots[slot]
      if (held?.buffer && demand?.slot === slot && held.decoder?.storage === storageFor(demand) && validArea(demand)
        && demand.codedPixels <= BigInt(held.decoder.area)
        && demand.inputBytes <= BigInt(held.buffer.bytes)) {
        // A retained pool keeps its old charge. Leave room for every other shared slot.
        const extra = held.decoder.session ? held.decoder.area - Number(demand.codedPixels) : 0
        if (extra > headroom) continue
        headroom -= extra
        approved.add(credit)
      }
    }
    return [...approved]
  }

  function pool(loan: Reservation, slot: Slot, storage: 'copy' | 'shared') {
    const shared = storage === 'shared'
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
      if (!bytes) return { reason: 'refused' as const, detail: 'Empty input pool' }
      loan.held.decoder = { area: Number(slot.codedPixels), storage }
      return gpu(options, loan, bytes)
    }
    let result
    try { result = preview.reserveDetailed(`playback-${++session}`, slot, Number(size)) }
    catch (error) { return resourceFailure(options, Number(bytes) / MIB, error) }
    if ('reason' in result) {
      return limit(result.reason, `inputBytes=${slot.inputBytes} ${result.reason}`,
        result.reason === 'bytes' ? bytes : result.asked, result.held, result.limit)
    }
    loan.held.decoder = { area: result.codedPixelArea, storage, session: result }
    loan.pool(result.bufferLease, () => preview.release(result))
  }

  function capacity(q: Body<'Capacity'>) {
    return transaction<Lease[]>(options, open => {
      const policy = options.policy()
      if (q.spare && !policy.allowSpare) return limit('refused', 'spare', 1, 0, 0)
      const loans: Lease[] = []
      for (const slot of q.slots) {
        const storage = storageFor(slot)
        const loan = open()
        const denial = pool(loan, slot, storage)
          ?? memory(options, loan, previewDecoderMiB(Number(slot.codedPixels), storage))
        if (denial) {
          denial.detail = `slot ${slot.slot} ${denial.detail}`
          return denial
        }
        live.set(loan, loan.held)
        loan.hold(() => live.delete(loan))
        loans.push(loan)
      }
      return loans
    })
  }

  return { capacity, retained }
}
