import { isDeepStrictEqual } from 'node:util'
import type { Project } from '../../state/model'
import type { Body, Scope } from '../wire'
import type { Event, Worker } from '../worker'
import type { DocumentAttachment, DocumentEvent, DocumentHost, ProjectSource } from './contract'
import { Preparation, type Prepared } from './prepare'
import { projectPicture, type Projection } from './project'

export type * from './contract'

type Attempt = {
  revision: bigint
  projection: Projection
  abort: AbortController
  prepared?: Prepared
  scope?: Scope
  denied?: boolean
  replacedProducer?: boolean
}

type Process = {
  transport: Prepared['transport']
  worker?: Worker
  owner: Attempt
}

function producerFinished({ scope, reason }: Body<'Refused'>) {
  // The adapter assigns a session only after submission. Closed and overlapping
  // submissions are host faults, and exhausted identities also stop the producer.
  return scope.session === 0n && (reason === 'identityExhausted' || (typeof reason === 'object' && 'host' in reason))
}

class View {
  private readonly preparation: Preparation
  private revision = 0n
  private desired?: Attempt
  private process?: Process
  private unsubscribe?: () => void
  private pending?: Project
  private scheduled = false

  constructor(private readonly host: DocumentHost, private readonly view: bigint, failed: Set<string>) {
    this.preparation = new Preparation(host, failed)
  }

  attach(project: ProjectSource) {
    this.unsubscribe = project.subscribe(e => {
      // Backstop for hosts that missed detaching before a project swap.
      if (e.replaced) this.detach()
      else this.change(e.new_snapshot)
    })
    this.change(project.snapshot())
  }

  detach() {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.pending = undefined
    this.desired?.abort.abort()
    this.desired = undefined
    this.retire()
  }

  private retire() {
    const old = this.process
    this.process = undefined
    old?.worker?.shutdown('retired')
  }

  private change(project: Project) {
    this.pending = project
    if (this.scheduled) return
    this.scheduled = true
    this.host.defer(() => {
      this.scheduled = false
      this.reconcile()
    })
  }

  // A worker reply or preparation completion can beat the scheduled turn.
  private reconcile() {
    if (!this.pending || !this.unsubscribe) return
    const projection = projectPicture(this.pending)
    this.pending = undefined
    const current = this.desired
    if (current && isDeepStrictEqual(current.projection, projection)) return
    if (current && !current.scope && !current.abort.signal.aborted) {
      current.abort.abort()
      this.process?.worker?.park()
    }
    this.begin(projection, ++this.revision)
  }

  private begin(projection: Projection, revision: bigint) {
    this.desired?.abort.abort()
    const attempt: Attempt = { projection, revision, abort: new AbortController() }
    this.desired = attempt
    this.host.event({ kind: 'preparing', view: this.view, revision })
    if (attempt.abort.signal.aborted) return
    void this.preparation.prepare(projection, attempt.abort.signal).then(prepared => {
      this.reconcile()
      if (!this.current(attempt)) return
      attempt.prepared = prepared
      this.stage(attempt, prepared)
    }).catch(error => {
      this.reconcile()
      if (this.current(attempt)) this.fail(attempt, error instanceof Error ? error : Error(String(error)))
    })
  }

  private current(attempt: Attempt) {
    return this.desired === attempt && !this.pending && !attempt.abort.signal.aborted
  }

  private stage(attempt: Attempt, prepared: Prepared) {
    const { transport, project, paths } = prepared
    if (this.process?.transport !== transport) this.retire()
    if (!this.current(attempt)) return
    if (!this.process) {
      const process: Process = { transport, owner: attempt }
      this.process = process
      const worker = this.host.launch({ mode: this.host.mode, transport }, e => this.receive(process, e))
      if (this.process !== process) {
        worker.shutdown('retired')
        return
      }
      process.worker = worker
    }
    const process = this.process
    this.reconcile()
    if (!this.current(attempt)) return
    const { view } = this
    const { revision } = attempt
    const accepted = process.worker!.stage({
      view, revision, project, paths, policy: this.host.policy, output: 'rgba8', requireHardware: this.host.requireHardware || transport === 'shared-d3d11',
    }, () => {
      process.owner = attempt
      if (this.current(attempt)) this.host.event({ kind: 'staged', view, revision })
    })
    if (this.process !== process || !this.current(attempt)) return
    // Child exit closes the port before pipe close delivers Exit. That process is already dead.
    if (!accepted) this.lost(process, Error('Stage unavailable'))
  }

  private fail(attempt: Attempt, cause: Extract<DocumentEvent, { kind: 'failed' }>['cause']) {
    attempt.abort.abort()
    this.process?.worker?.park()
    this.host.event({ kind: 'failed', view: this.view, revision: attempt.revision, cause })
  }

  private lost(process: Process, cause: Extract<Event, { kind: 'Failure' | 'Exit' }> | Error) {
    this.process = undefined
    const attempt = this.desired
    if (!attempt) return
    if (!this.current(attempt)) return
    if (process.owner === attempt) this.fail(attempt, cause)
    else if (attempt.prepared) this.stage(attempt, attempt.prepared)
  }

  private receive(process: Process, e: Event) {
    if (e.kind === 'Settled') {
      if (this.unsubscribe) this.host.event(e)
      return
    }
    this.reconcile()
    const attempt = this.desired
    if (!attempt || this.process !== process) {
      if (e.kind === 'Picture') e.release()
      return
    }
    if (e.kind === 'Exit' || e.kind === 'Failure') return this.lost(process, e)
    const { revision, prepared } = attempt
    const { view } = this
    if (e.kind === 'Unsent') {
      if (this.current(attempt) && e.view === view && e.revision === revision) this.fail(attempt, e)
      return
    }
    if (!('body' in e) || !('scope' in e.body)) return
    const { scope } = e.body
    if (e.kind === 'Refused' && producerFinished(e.body)) {
      this.retire()
      if (!prepared || !this.current(attempt)) return
      // A queued successor has yet to send its first Stage.
      if (process.owner === attempt) {
        if (attempt.replacedProducer) return this.fail(attempt, e)
        attempt.replacedProducer = true
      }
      return this.stage(attempt, prepared)
    }
    // A retry shares the revision. Its predecessor still owes Ended until the retry is sent.
    if (process.owner !== attempt || !prepared || !this.current(attempt) || scope.view !== view || scope.revision !== revision) {
      if (e.kind === 'Picture') e.release()
      return
    }
    switch (e.kind) {
      case 'Ready':
        attempt.scope = scope
        this.host.event({ kind: 'serving', view, revision, scope })
        break
      case 'Inspection': case 'Picture':
        if (scope.session === attempt.scope?.session) this.host.event(e)
        else if (e.kind === 'Picture') e.release()
        break
      case 'Invalid':
        this.fail(attempt, e)
        break
      case 'Refused': case 'Ended': {
        const { reason } = e.body
        attempt.abort.abort()
        if (e.kind === 'Refused' && e.body.previousSceneUsable) process.worker?.park()
        if (typeof reason === 'object' && 'admissionDenied' in reason) {
          attempt.denied = true
          this.host.event({ kind: 'denied', view, revision, reason, planDenial: e.planDenial })
        } else if (typeof reason === 'object' && 'source' in reason && prepared.ban(reason.source)) {
          this.begin(attempt.projection, revision)
        } else if (e.kind === 'Refused' || (typeof reason === 'object' && 'refused' in reason)) {
          this.host.event({ kind: 'refused', view, revision, reason })
        } else this.fail(attempt, e)
        break
      }
    }
  }

  reset() {
    if (!this.unsubscribe) return
    const projection = this.pending ? projectPicture(this.pending) : this.desired?.projection
    if (!projection) return
    this.pending = undefined
    this.retire()
    this.begin(projection, ++this.revision)
  }

  capacityChanged() {
    this.reconcile()
    const attempt = this.desired
    if (!this.pending && attempt?.denied) this.begin(attempt.projection, attempt.revision)
  }

  observe(sample: Parameters<Worker['observe']>[0]) {
    return !!this.desired?.scope && this.current(this.desired) && !!this.process?.worker?.observe(sample)
  }
}

export function createDocument(host: DocumentHost): DocumentAttachment {
  const failed = new Set<string>()
  let view = 0n
  let active: View | undefined
  return {
    attach(project) {
      active?.detach()
      active = new View(host, ++view, failed)
      active.attach(project)
      return view
    },
    detach() { active?.detach(); active = undefined },
    reset() { active?.reset() },
    capacityChanged() { active?.capacityChanged() },
    observe(sample) { return active?.observe(sample) ?? false },
  }
}
