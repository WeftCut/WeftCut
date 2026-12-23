import type { Control, ViewRevision } from '../../../shared/nativeViewer'
import type { PreviewGpuBudgetLease } from '../../previewGpuBudget'
import type { Amounts } from '../governor'
import type { Denial } from '../worker'
import type { Desktop } from '.'
import { viewer } from './policy'

type Clear = Extract<Control, { kind: 'clear' }>

function matches(scope: ViewRevision | undefined, value: ViewRevision) {
  return scope && scope.view === value.view && scope.revision === value.revision
}

export interface DecoderCredits {
  storage(bytes: number): void
  acquired(lease: PreviewGpuBudgetLease): void
  returned(lease: PreviewGpuBudgetLease): void
  settled(): void
  released(lease: object, buffer?: object): void
}

export function createHandover(send: (message: Clear) => void) {
  let pending: { message: Clear, beforeSend?: () => void } | undefined
  let offered: ViewRevision | undefined
  let denied = false
  let yielded = false
  let blocked = false
  let storageBytes = 0
  const credits = new Map<PreviewGpuBudgetLease, bigint>()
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

  function editorShare(reason: Denial['reason'], { preview, buffers, resources }: Desktop['budgets']) {
    switch (reason) {
      case 'resource':
        return resources.snapshot().holders?.reduce((sum, h) => h.kind === 'editor' ? sum + h.mib : sum, 0) ?? 0
      case 'sessions':
        return preview.snapshot().sessions.used - credits.size
      case 'area':
        return preview.snapshot().codedPixelArea.used - [...credits.keys()].reduce((sum, lease) => sum + lease.codedPixelArea, 0)
      case 'bytes':
        // Retired imports remain in preview_bytes until Chromium's last
        // reference drops, so this is an upper bound on a yield.
        return buffers.snapshot().preview_bytes - storageBytes - [...credits.keys()].reduce((sum, lease) => sum + lease.bufferLease.bytes, 0)
    }
  }

  return {
    supersede,
    newView() { blocked = false },
    ledgerReleased() { blocked = false },
    offer(scope: ViewRevision, reason: Denial['reason'], amounts: Amounts | undefined, desktop: Desktop): Clear {
      if (yielded) blocked = true
      let editor: number | undefined
      if (amounts && (!blocked || desktop.offerSkipped)) {
        editor = editorShare(reason, desktop.budgets)
        if (!blocked && editor !== undefined && amounts.asked <= amounts.limit - (amounts.held - editor)) {
          // A plan can be denied before the first open carries the limits.
          return { kind: 'clear', reason: 'denied', makeRoom: { ...scope, firstMs: viewer.page.limits.firstMs } }
        }
      }
      desktop.offerSkipped?.(scope, reason, amounts, editor, blocked)
      return { kind: 'clear', reason: 'denied' }
    },
    clear(message: Clear, beforeSend?: () => void) {
      supersede()
      pending = { message, beforeSend }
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
        storage(bytes) { storageBytes += bytes },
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
