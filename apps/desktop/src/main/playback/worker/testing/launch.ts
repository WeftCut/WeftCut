import { vi } from 'vitest'
import type { Event, Launch, Spec, Worker } from '..'
import { ready } from './scripted'

export class ScriptedWorker implements Worker {
  constructor(readonly config: Pick<Launch, 'mode' | 'delivery'>, readonly send: (event: Event) => void) {}
  stages: Spec[] = []
  stage(spec: Spec, sent?: (command: bigint) => void) {
    this.stages.push(spec)
    sent?.(BigInt(this.stages.length))
    return true
  }
  get last() { return this.stages.at(-1)! }
  scope(spec = this.last) {
    return { view: spec.view, revision: spec.revision, session: BigInt(this.stages.indexOf(spec) + 1) }
  }
  serve(spec = this.last) {
    this.send({ kind: 'Ready', body: { ...ready, scope: this.scope(spec) } })
  }
  park = vi.fn(() => true)
  shutdown = vi.fn(() => true)
  observe = vi.fn(() => true)
  fault = vi.fn(() => true)
}
