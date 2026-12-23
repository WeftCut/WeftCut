import { createDesktopGovernor, denialAmounts, inspectionOutputs, type OutputProvider, type Wake } from '../governor'
import type { Denial, Governor, Launch } from '../worker'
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
  { preview, buffers, resources }: Desktop['budgets'], delivery: Launch['delivery'], notify: (cause: Wake) => void,
  outputs: OutputProvider = inspectionOutputs, luid?: string | null,
  credits?: DecoderCredits,
) {
  const worker = Symbol()
  let latest = 0n
  let allocating: Owner

  function wakes(lease: object, buffer?: object) {
    const owner = owners.get(lease)
    if (!owner) credits?.released(lease, buffer)
    if (owner?.worker !== worker || owner.session !== latest) return true
    // A reader can keep this attempt's output set charged beyond Ended.
    subscription.rebaseLedger()
    return false
  }

  const governor = createDesktopGovernor({
    resources, delivery, outputs, preview, buffers, wakes,
    policy: () => outputs.kind === 'inspection' ? inspection.governor
      : { ...inspection.governor, outputCount: viewer.outputCount },
    track(held) {
      if (held.buffer) owners.set(held.buffer, allocating)
      if (held.decoder?.session) owners.set(held.decoder.session, allocating)
      return credits?.acquired(held)
    },
  })
  // A release can beat the denial reply by a pipe turn. Remember it until
  // the attachment knows the outcome, even if a prior scene is still active.
  let awaiting = false
  let released: Wake | undefined
  let denial: Denial | undefined
  const subscription = governor.onRelease(cause => {
    if (denial?.reason === 'refused') return
    if (awaiting) released = cause
    else notify(cause)
  })

  function reset() {
    subscription.ledger(false)
    awaiting = false
    released = undefined
    denial = undefined
  }

  const questions: Governor = {
    plan(quote, existing) {
      reset()
      latest = quote.scope.session
      allocating = { worker, session: latest }
      const answer = governor.plan(quote, existing)
      if (!('reason' in answer)) return answer
      denial = answer
      awaiting = true
      if (outputs.kind === 'shared-d3d11') {
        return { ...answer, detail: `${answer.detail} workerLuid=${quote.adapterLuid} poolLuid=${luid ?? null}` }
      }
      return answer
    },
    capacity(question) {
      allocating = { worker, session: question.scope.session }
      const answer = governor.capacity(question)
      if (allocating.session === latest && !Array.isArray(answer)) {
        denial = answer
        awaiting = true
      }
      return answer
    },
  }
  return {
    ...questions,
    reset,
    denied(reason: Denial['reason']) {
      // The ledger has no lease identity to check against cancelled. Start
      // comparing amounts after the batch rollback and Ended's plan returns.
      subscription.ledger(reason === 'resource')
      return denial?.reason === reason ? denialAmounts(denial) : undefined
    },
    unsubscribe() {
      reset()
      subscription.stop()
    },
    finished(session: bigint) {
      if (!awaiting || session !== latest) return
      awaiting = false
      if (released) notify(released)
    },
  }
}
