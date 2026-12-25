import { isDeepStrictEqual } from 'node:util'
import type { Availability } from '../../../shared/nativeViewer'
import type { Project } from '../../state/model'
import type { Body, Scope } from '../wire'
import { PictureRefusal, type Event, type Worker } from '../worker'
import type { DocumentAttachment, DocumentEvent, DocumentHost, ProjectSource } from './contract'
import { Preparation, type Prepared } from './prepare'
import { projectPicture, type Projection } from './project'

export type * from './contract'

export { PictureRefusal }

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
  worker?: Worker
  owner: Attempt
  pictures: Map<bigint, () => void>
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
  private latest!: Project
  private pending = false
  private resuming = false
  private scheduled = false

  constructor(private readonly host: DocumentHost, private readonly view: bigint, failed: Set<string>,
    private readonly parked: () => boolean, private readonly divisor: () => number) {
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
    this.pending = false
    this.desired?.abort.abort()
    this.desired = undefined
    this.retire()
  }

  private retire() {
    const old = this.process
    this.process = undefined
    old?.worker?.shutdown('retired')
  }

  refresh() {
    if (this.unsubscribe) this.change(this.latest)
  }

  private change(project: Project) {
    this.latest = project
    this.pending = true
    if (this.parked() || this.scheduled) return
    this.scheduled = true
    this.host.defer(() => {
      this.scheduled = false
      this.reconcile()
    })
  }

  // A worker reply or preparation completion can beat the scheduled turn.
  private reconcile() {
    // A retiring worker has no current attempt to defend. Its receipts
    // must not split a burst of page changes into separate preparations.
    if (!this.pending || this.parked() || (!this.desired && this.scheduled)) return
    const projection = projectPicture(this.latest, this.divisor())
    this.pending = false
    const current = this.desired
    if (current && isDeepStrictEqual(current.projection, projection)) return
    if (current && !current.scope && !current.abort.signal.aborted) {
      current.abort.abort()
      this.process?.worker?.park()
    }
    this.begin(projection, ++this.revision)
  }

  private begin(projection: Projection, revision: bigint, retry?: Prepared) {
    this.desired?.abort.abort()
    const attempt: Attempt = { projection, revision, abort: new AbortController() }
    this.desired = attempt
    if (this.resuming) {
      this.resuming = false
      this.host.event({ kind: 'resumed', view: this.view, revision })
    }
    this.host.event({ kind: 'preparing', view: this.view, revision })
    if (attempt.abort.signal.aborted) return
    const pending = retry ? Promise.resolve(retry) : this.preparation.prepare(projection, attempt.abort.signal)
    void pending.then(prepared => {
      this.reconcile()
      if (!this.current(attempt)) return
      attempt.prepared = prepared
      this.stage(attempt, prepared)
    }).catch(error => {
      this.reconcile()
      if (!this.current(attempt)) return
      if (error instanceof PictureRefusal) this.pictureRefused(error.message)
      else this.fail(attempt, error instanceof Error ? error : Error(String(error)))
    })
  }

  private current(attempt: Attempt) {
    return this.desired === attempt && !this.pending && !attempt.abort.signal.aborted
  }

  private stage(attempt: Attempt, prepared: Prepared) {
    const { project, paths, renderDivisor } = prepared
    if (!this.current(attempt)) return
    if (!this.process) {
      const process: Process = { owner: attempt, pictures: new Map() }
      this.process = process
      const worker = this.host.launch({ mode: this.host.mode, delivery: this.host.delivery }, e => this.receive(process, e))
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
      view, revision, project, paths, pictures: prepared.pictures, sequences: prepared.sequences?.bindings,
      renderDivisor,
      policy: this.host.policy, output: 'rgba8', requireHardware: this.host.requireHardware || this.host.delivery !== 'bytes',
    }, command => {
      // Queue overflow can fail this process during the send, before this callback.
      if (this.process !== process) return
      if (prepared.pictures && this.host.holdPictures) process.pictures.set(command, this.host.holdPictures(prepared.pictures))
      process.owner = attempt
      if (this.current(attempt)) this.host.event({ kind: 'staged', view, revision, degrade: prepared.degrade })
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
    // A superseded revision can still serve while its replacement prepares.
    if (e.kind === 'Ended' || ((e.kind === 'Refused' || e.kind === 'Invalid') && !e.body.scope.session)) {
      process.pictures.get(e.body.command)?.()
      process.pictures.delete(e.body.command)
    }
    // Exit follows either Failure or a Bye with every command settled.
    if (e.kind === 'Failure') {
      for (const release of process.pictures.values()) release()
      process.pictures.clear()
    }
    if (e.kind === 'Settled') {
      if (this.unsubscribe) this.host.event(e)
      return
    }
    this.reconcile()
    const attempt = this.desired
    if (this.process === process && (e.kind === 'Exit' || e.kind === 'Failure')) return this.lost(process, e)
    if (!attempt || this.process !== process) {
      if (e.kind === 'Picture') e.release()
      return
    }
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
        this.host.event({ kind: 'serving', view, revision, scope, degrade: prepared.degrade })
        break
      case 'Inspection': case 'Picture':
        if (scope.session === attempt.scope?.session) this.host.event(e)
        else if (e.kind === 'Picture') e.release()
        break
      case 'Invalid':
        this.fail(attempt, e)
        break
      case 'SourceFailed': case 'Refused': case 'Ended': {
        const sourceFailed = (source: Body<'SourceFailed'>['source']) => {
          const retry = prepared.retry(source)
          if (retry) this.begin(attempt.projection, revision, retry)
          else this.fail(attempt, e.kind === 'SourceFailed' ? Error(source.message) : e)
        }
        if (e.kind === 'SourceFailed') return sourceFailed(e.body.source)
        if (e.kind === 'Ended' && e.body.reason === 'replaced') return
        const { reason } = e.body
        const denial = typeof reason === 'object' && 'admissionDenied' in reason ? reason : undefined
        // A withdrawn plan can end for an unrelated reason. Only consume our own answer.
        const excess = e.planDenial?.degrade
        if (excess && denial?.admissionDenied === e.planDenial?.reason) {
          const reduced = prepared.reduce(excess)
          if (!reduced) return this.fail(attempt, Error('Shared slot plan did not change'))
          return this.begin(attempt.projection, revision, reduced)
        }
        attempt.abort.abort()
        if (e.kind === 'Refused' && e.body.previousSceneUsable) process.worker?.park()
        if (typeof reason === 'object' && 'source' in reason) return sourceFailed(reason.source)
        if (denial) {
          attempt.denied = true
          this.host.event({ kind: 'denied', view, revision, reason: denial, planDenial: e.planDenial })
        } else if (e.kind === 'Refused' || (typeof reason === 'object' && 'refused' in reason)) {
          const refusal = typeof reason === 'object' && 'refused' in reason ? reason.refused : undefined
          if (typeof refusal === 'object' && 'absent' in refusal) prepared.sequences?.miss(refusal.absent)
          if (typeof refusal === 'object' && 'picture' in refusal) {
            const failure = refusal.picture
            const layerId = Object.entries(prepared.pictures ?? {}).find(([, p]) => p?.key === failure.key)?.[0]
            if (layerId !== undefined) {
              return this.host.event({ kind: 'refused', view, revision,
                reason: { refused: { picture: { ...failure, layerId } } } })
            }
          }
          this.host.event({ kind: 'refused', view, revision, reason })
        } else this.fail(attempt, e)
        break
      }
    }
  }

  park(value: Exclude<Availability, 'available'>) {
    if (typeof value === 'object') {
      this.reconcile()
      if (value.view !== String(this.view) || value.revision !== String(this.revision)) return
    }
    const attempt = this.desired
    if (!attempt) return
    this.desired = undefined
    attempt.abort.abort()
    this.process?.worker?.park()
    this.resuming = true
    this.host.event({ kind: 'parked', view: this.view, revision: attempt.revision,
      reason: typeof value === 'string' ? value : value.reason })
  }

  resume() {
    if (!this.unsubscribe) return
    this.resuming = true
    this.change(this.latest)
  }

  reset() {
    if (!this.unsubscribe) return
    this.retire()
    if (this.parked()) return
    this.begin(projectPicture(this.latest, this.divisor()), ++this.revision)
  }

  pictureRefused(reason: string) {
    const attempt = this.desired
    if (!attempt) return
    attempt.abort.abort()
    this.process?.worker?.park()
    this.host.event({ kind: 'refused', view: this.view, revision: attempt.revision, reason: { refused: { other: reason } } })
  }

  picturesChanged() {
    const attempt = this.desired
    this.reconcile()
    if (!attempt || this.desired !== attempt) return
    if (!attempt.scope && attempt.prepared) this.process?.worker?.park()
    this.begin(attempt.projection, attempt.revision)
  }

  capacityChanged(onRetry?: () => void) {
    this.reconcile()
    const attempt = this.desired
    if (!this.pending && attempt?.denied) {
      onRetry?.()
      const limits = attempt.prepared?.degrade?.limits
      const reuse = limits && isDeepStrictEqual(limits, this.host.hardwareLimits())
      this.begin(attempt.projection, attempt.revision, reuse ? attempt.prepared : undefined)
    }
  }

  observe(sample: Parameters<Worker['observe']>[0]) {
    return !!this.desired?.scope && this.current(this.desired) && !!this.process?.worker?.observe(sample)
  }
}

export function createDocument(host: DocumentHost): DocumentAttachment {
  const failed = new Set<string>()
  let view = 0n
  let active: View | undefined
  let parked = false
  let divisor = 1
  return {
    attach(project) {
      active?.detach()
      active = new View(host, ++view, failed, () => parked, () => divisor)
      active.attach(project)
      return view
    },
    detach() { active?.detach(); active = undefined },
    reset() { active?.reset() },
    setRenderDivisor(next) {
      if (divisor === next) return
      divisor = next
      active?.refresh()
    },
    availability(value) {
      if (typeof value === 'string') {
        if (parked === (value !== 'available')) return
        parked = value !== 'available'
        if (value === 'available') return active?.resume()
      }
      active?.park(value)
    },
    picturesChanged() { active?.picturesChanged() },
    pictureRefused(reason) { active?.pictureRefused(reason) },
    capacityChanged(onRetry) { active?.capacityChanged(onRetry) },
    observe(sample) { return active?.observe(sample) ?? false },
  }
}
