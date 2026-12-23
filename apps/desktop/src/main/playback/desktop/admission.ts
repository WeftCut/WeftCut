import { createDesktopGovernor, inspectionOutputs, type OutputProvider } from '../governor'
import type { Governor, Launch } from '../worker'
import type { Desktop } from '.'
import type { DecoderCredits } from './handover'
import { inspection, viewer } from './policy'

// A worker can retire after its replacement has subscribed to the same
// budgets. Session numbers are local to a launch.
type Owner = { worker: symbol, session: bigint }
const owners = new WeakMap<object, Owner>()

// A retry needs the same scene and decoder loans again. Exclude their
// returns by identity before coalescing, so an unrelated return in the
// same turn still wakes the view. A new plan can use the old scene's loans.
export function admission(
  { preview, buffers, resources }: Desktop['budgets'], transport: Launch['transport'], notify: () => void,
  outputs: OutputProvider = inspectionOutputs, luid?: string | null,
  credits?: DecoderCredits,
) {
  const worker = Symbol()
  let latest = 0n
  let allocating: Owner

  function wakes(lease: object, buffer?: object) {
    const owner = owners.get(lease)
    if (!owner) credits?.released(lease, buffer)
    return owner?.worker !== worker || owner.session !== latest
  }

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
        if (wakes(lease)) notify(lease)
      }),
    },
    preview: {
      ...preview,
      reserveDetailed(...args) {
        const lease = preview.reserveDetailed(...args)
        if (!('reason' in lease)) {
          credits?.acquired(lease)
          owners.set(lease, allocating)
          owners.set(lease.bufferLease, allocating)
        }
        return lease
      },
      release(lease, retain) {
        preview.release(lease, retain)
        if (lease) credits?.returned(lease)
      },
      onRelease: notify => preview.onRelease(lease => {
        if (wakes(lease, lease.bufferLease)) notify(lease)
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
      allocating = { worker, session: latest }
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
      allocating = { worker, session: question.scope.session }
      const answer = governor.capacity(question)
      if (allocating.session === latest && !Array.isArray(answer)) awaiting = true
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
