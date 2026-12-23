import { createDesktopGovernor, inspectionOutputs, type OutputProvider } from '../governor'
import type { Governor, Launch } from '../worker'
import type { Desktop } from '.'
import { inspection, viewer } from './policy'

// A retry needs the same scene and decoder loans again. Exclude their
// returns by identity before coalescing, so an unrelated return in the
// same turn still wakes the view. A new plan can use the old scene's loans.
export function admission(
  { preview, buffers, resources }: Desktop['budgets'], transport: Launch['transport'], notify: () => void,
  outputs: OutputProvider = inspectionOutputs, luid?: string | null,
) {
  const owners = new WeakMap<object, bigint>()
  let latest = 0n
  let allocating: bigint
  const governor = createDesktopGovernor({
    resources, transport, outputs,
    policy: () => outputs.kind === 'inspection' ? inspection.governor
      : { ...inspection.governor, outputCount: viewer.outputCount },
    buffers: {
      ...buffers,
      reserve(...args) {
        const lease = buffers.reserve(...args)
        if (lease) owners.set(lease, allocating)
        return lease
      },
      onRelease: notify => buffers.onRelease(lease => {
        if (owners.get(lease) !== latest) notify(lease)
      }),
    },
    preview: {
      ...preview,
      reserveDetailed(...args) {
        const lease = preview.reserveDetailed(...args)
        if (!('reason' in lease)) {
          owners.set(lease, allocating)
          owners.set(lease.bufferLease, allocating)
        }
        return lease
      },
      onRelease: notify => preview.onRelease(lease => {
        if (owners.get(lease) !== latest) notify(lease)
      }),
    },
  })
  // A release can beat the denial reply by a pipe turn. Remember it until
  // the attachment knows the outcome, even if a prior scene is still active.
  let awaiting = false
  let released = false
  let permanent = false
  const stop = governor.onRelease(() => {
    if (permanent) return
    if (awaiting) released = true
    else notify()
  })
  const questions: Governor = {
    plan(quote, existing) {
      latest = quote.scope.session
      allocating = latest
      const answer = governor.plan(quote, existing)
      permanent = 'reason' in answer && answer.reason === 'refused'
      awaiting = 'reason' in answer
      released = false
      if ('reason' in answer && outputs.kind === 'shared') {
        return { ...answer, detail: `${answer.detail} workerLuid=${quote.adapterLuid} poolLuid=${luid ?? null}` }
      }
      return answer
    },
    capacity(question) {
      allocating = question.scope.session
      const answer = governor.capacity(question)
      if (allocating === latest && !Array.isArray(answer)) awaiting = true
      return answer
    },
  }
  return {
    ...questions,
    unsubscribe() {
      stop()
      released = false
    },
    finished(session: bigint) {
      if (!awaiting || session !== latest) return
      awaiting = false
      if (released) notify()
    },
  }
}
