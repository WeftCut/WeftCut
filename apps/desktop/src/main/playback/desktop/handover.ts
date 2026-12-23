import type { Control, ViewRevision } from '../../../shared/nativeViewer'

type Clear = Extract<Control, { kind: 'clear' }>

function matches(scope: ViewRevision | undefined, value: ViewRevision) {
  return scope && scope.view === value.view && scope.revision === value.revision
}

export interface DecoderCredits {
  acquired(lease: object): void
  returned(lease: object): void
  settled(): void
  released(lease: object, buffer?: object): void
}

export function createHandover(send: (message: Clear) => void) {
  let pending: { message: Clear, beforeSend?: () => void } | undefined
  let offered: ViewRevision | undefined
  let denied = false
  let yielded = false
  let blocked = false
  const credits = new Map<object, bigint>()
  const retiring = new WeakSet<object>()

  function flush() {
    if (!pending || credits.size) return
    const { message, beforeSend } = pending
    pending = undefined
    if (message.makeRoom) {
      offered = message.makeRoom
      denied = true
    }
    beforeSend?.()
    send(message)
  }

  function forgetOffer() {
    offered = undefined
    denied = false
    yielded = false
  }

  function supersede(scope?: ViewRevision) {
    pending = undefined
    // A session return can restage the same revision before the report
    // arrives. Keep the offer for attribution, without waking twice.
    if (scope && matches(offered, scope)) denied = false
    else forgetOffer()
  }

  return {
    supersede,
    newView() { blocked = false },
    clear(message: Clear, beforeSend?: () => void) {
      if (message.reason === 'denied' && yielded) blocked = true
      supersede()
      pending = { message: blocked && message.makeRoom ? { kind: 'clear', reason: 'denied' } : message, beforeSend }
      flush()
    },
    yielded(value: unknown) {
      if (!value || typeof value !== 'object' || Object.keys(value).length !== 2
        || !matches(offered, value as ViewRevision)) return false
      yielded = true
      return denied
    },
    // Ready announces a serving scope before its first decoder request.
    // A picture proves that admission actually succeeded.
    picture() {
      blocked = false
      forgetOffer()
    },
    worker(worker: bigint): DecoderCredits {
      return {
        acquired(lease) { credits.set(lease, worker) },
        returned(lease) {
          if (credits.delete(lease) && pending) queueMicrotask(flush)
        },
        settled() {
          for (const [lease, owner] of credits) if (owner === worker) credits.delete(lease)
          flush()
        },
        released(lease, buffer) {
          // Count a session once. Its last imported texture can outlive
          // a retry and still wake admission when it returns.
          if (buffer) retiring.add(buffer)
          if (!retiring.has(lease)) blocked = false
        },
      }
    },
  }
}
