import { MIB } from '../../../shared/performance-settings'
import type { Denial, Grant, Lease } from '../worker'
import type { GovernorOptions } from '.'

type Amount = number | bigint

export function limit(reason: Denial['reason'], name: string, asked: Amount | string, held: Amount, max: Amount): Denial {
  return { reason, detail: `${name} asked=${asked} held=${held} limit=${max}` }
}

// A synchronous rollback cannot make capacity available to another caller.
// Waking on it would turn a failed multi-slot retry into a busy loop.
const cancelled = new WeakSet<object>()

export function subscribe({ preview, buffers }: GovernorOptions, notify: () => void) {
  let active = true
  let queued = false
  function released(lease: object) {
    if (queued || cancelled.has(lease)) return
    queued = true
    // The worker forbids reentry during release. Coalesce a decoder and its buffer.
    queueMicrotask(() => {
      queued = false
      if (active) notify()
    })
  }
  const stopPreview = preview.onRelease(released)
  const stopBuffers = buffers.onRelease(released)
  return () => { active = false; stopPreview(); stopBuffers() }
}

export class Reservation implements Lease {
  private readonly releases: (() => void)[] = []
  private readonly charges: object[] = []

  hold(release: () => void, ...charges: object[]) {
    this.releases.push(release)
    this.charges.push(...charges)
  }

  cancel() {
    for (const charge of this.charges) cancelled.add(charge)
    this.release()
  }

  release() {
    for (const release of this.releases.splice(0).reverse()) {
      try { release() }
      catch (error) { console.warn('Playback reservation release failed', error) }
    }
  }
}

export function transaction<T extends Lease[] | Grant>(
  acquire: (open: () => Reservation) => T | Denial,
): T | Denial {
  const loans: Reservation[] = []
  let committed = false
  try {
    const result = acquire(() => {
      const loan = new Reservation()
      loans.push(loan)
      return loan
    })
    committed = !('reason' in result)
    return result
  } catch (error) {
    return { reason: 'resource', detail: String(error) }
  } finally {
    if (!committed) for (const loan of loans.reverse()) loan.cancel()
  }
}

export function resourceFailure({ resources }: GovernorOptions, mib: number, error: unknown): Denial {
  const denial = limit('resource', 'MiB', Math.ceil(mib), resources.snapshot().reserved_mib, resources.limitMiB())
  return { ...denial, detail: `${denial.detail} (${String(error)})` }
}

export function memoryBytes(options: GovernorOptions, loan: Reservation, bytes: bigint) {
  const unit = BigInt(MIB)
  return memory(options, loan, Number((bytes + unit - 1n) / unit))
}

export function memory(options: GovernorOptions, loan: Reservation, mib: number) {
  if (!mib) return
  try { loan.hold(options.resources.reserve(0, mib)) }
  catch (error) { return resourceFailure(options, mib, error) }
}

export function gpu(options: GovernorOptions, loan: Reservation, bytes: bigint) {
  if (!bytes) return
  const { buffers } = options
  try {
    const lease = Number.isSafeInteger(Number(bytes)) && buffers.reserve('preview', Number(bytes))
    if (lease) {
      loan.hold(() => buffers.release(lease), lease)
      return
    }
    const { used_bytes, limit_bytes } = buffers.snapshot()
    return limit('bytes', 'GPU bytes', bytes, used_bytes, limit_bytes)
  } catch (error) {
    return resourceFailure(options, Number(bytes) / MIB, error)
  }
}
