import type { Control, Observation, Opening, Summary } from '../../../shared/nativeViewer'
import type { DocumentAttachment } from '../document'
import { inspection, viewer } from './policy'

const max = (1n << 64n) - 1n
function decimal(value: unknown, limit = max): value is string {
  return typeof value === 'string' && value.length <= 20 && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= limit
}

function matches(value: unknown, opening: Opening | undefined): value is Opening {
  if (!opening || !value || typeof value !== 'object') return false
  const { view, revision, root, firstEpoch } = value as Opening
  return view === opening.view && revision === opening.revision && root === opening.root && firstEpoch === opening.firstEpoch
}

function valid(value: Opening, previous?: Observation): value is Observation {
  const s = value as Observation
  if (!decimal(s.epoch) || BigInt(s.epoch) < BigInt(s.firstEpoch) || !decimal(s.sequence) || s.sequence === '0'
    || !decimal(s.pageObservedUs)) return false
  const size = Object.keys(s).length
  if (s.kind === 'position') {
    if (size !== 10 || typeof s.playing !== 'boolean' || !decimal(s.audibleUs, max >> 1n)) return false
  } else if (s.kind !== 'nested' || size !== 8) return false
  if (!previous) return true
  if (BigInt(s.pageObservedUs) < BigInt(previous.pageObservedUs)) return false
  if (s.epoch !== previous.epoch) return BigInt(s.epoch) > BigInt(previous.epoch)
  return BigInt(s.sequence) > BigInt(previous.sequence) && s.kind === 'position' && previous.kind === 'position'
    && s.playing && previous.playing
}

const fields: (keyof Summary)[] = ['exact', 'late', 'hold', 'none', 'older', 'stale', 'space', 'medianFrames', 'maxFrames']

export function pageClock(
  send: (message: Control) => void, observe: DocumentAttachment['observe'],
  delivery?: { observe(epoch: bigint): void, summary(stats: Summary): void }, high = 0n,
) {
  let opening: Opening | undefined
  let last: Observation | undefined
  let pending: Extract<Observation, { kind: 'position' }> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let next = 0
  let received = 0

  function cancel() {
    clearTimeout(timer)
    timer = undefined
    pending = undefined
    next = 0
  }

  function stop(message: Exclude<Control, { kind: 'open' }> | undefined) {
    cancel()
    opening = last = undefined
    if (message) send(delivery ? message : { kind: message.kind })
  }

  function flush() {
    timer = undefined
    const sample = pending
    if (!sample) return
    const now = performance.now()
    if (sample.playing && (now - received) * 1000 >= Number(inspection.policy.observationExpiryUs)) {
      pending = undefined
      return
    }
    if (now >= next) {
      next = now + inspection.cadenceMs
      const epoch = BigInt(sample.epoch)
      if (observe({
        epoch, sequence: BigInt(sample.sequence), playing: sample.playing, audibleUs: BigInt(sample.audibleUs),
        pageObservedUs: BigInt(sample.pageObservedUs), mainSendUs: BigInt(Math.round(now * 1000)),
      })) {
        delivery?.observe(epoch)
        pending = undefined
      }
    }
    if (pending) timer = setTimeout(flush, Math.ceil(next - now))
  }

  return {
    stop,
    serve(view: bigint, revision: bigint, root: string) {
      cancel()
      last = undefined
      opening = { view: String(view), revision: String(revision), root, firstEpoch: String(++high) }
      send({ ...opening, kind: 'open', cadenceMs: inspection.cadenceMs, ...(delivery && { viewer: viewer.page }) })
    },
    receive(value: unknown) {
      if (!matches(value, opening) || !valid(value, last)) return
      if (value.epoch !== last?.epoch) cancel()
      last = value
      high = BigInt(value.epoch)
      if (value.kind === 'nested') {
        delivery?.observe(high)
        return
      }
      pending = value
      received = performance.now()
      if (!timer) flush()
    },
    summary(scope: unknown, value: unknown) {
      if (!delivery || !matches(scope, opening) || !value || typeof value !== 'object') return
      const stats = value as Summary
      if (Object.keys(stats).length !== fields.length || !fields.every(key => {
        const n = stats[key]
        return typeof n === 'number' && n >= 0 && Number.isSafeInteger(key === 'medianFrames' ? n * 2 : n)
      })) return
      delivery.summary(stats)
    },
  }
}
