import { WireError, type Body, type Header, type Intent, type Message, type Scope, type WorkerHeader } from '../wire'
import { Pictures } from './pictures'
import type { Attempt, Failed, Host, Spec, Worker } from './contract'
import { check, Resources, same, type Binding } from './resources'

interface Pending {
  spec: Spec
  sent?: (command: bigint) => void
}

interface Scene {
  inputs: Map<bigint, [number, number]>
  log: Attempt
  output: Spec['output']
  hardware: boolean
  rejected?: boolean
  planRequest?: bigint
  binding?: Binding
  set?: bigint
  cancel?(): void
}

interface Receipt {
  stage: bigint
  serial: bigint
  due?: Body<'Parked'>
  cancel(): void
}

export interface Port {
  readonly uploading: boolean
  send(intent: Intent, payload?: Uint8Array): bigint | undefined
  watch(operation: 'stage' | 'park' | 'shutdown' | 'picture', command: bigint): () => void
  usable(): boolean
}

function message<K extends WorkerHeader['kind']>(h: Message<K>): Message<K> {
  return { kind: h.kind, body: h.body } as Message<K>
}

export class Ledger implements Worker {
  private readonly resources: Resources
  private stageId = 0n
  private parkId = 0n
  private session = 0n
  private set = 0n
  private failure?: Failed
  private negotiated = false
  private closing?: Body<'Shutdown'>
  private pending?: Pending
  private readonly pictures: Pictures
  private candidate?: Scene
  private serving?: Scene
  private readonly parks = new Map<bigint, Receipt>()
  readonly attempts: Attempt[] = []

  constructor(private readonly host: Host, private readonly port: Port) {
    this.resources = new Resources(host, intent => this.send(intent))
    this.pictures = new Pictures(host, (body, bytes) => this.send({ kind: 'PictureAnswer', body }, bytes), port)
  }

  private send(intent: Intent, payload?: Uint8Array) {
    const serial = this.port.send(intent, payload)
    // Every accepted send sees all deliveries through this callback.
    if (serial !== undefined) this.resources.acknowledged()
    return serial
  }

  private open() { return this.port.usable() && !this.closing }

  stage(spec: Spec, sent?: (command: bigint) => void) {
    if (!this.open()) return false
    this.pending = { spec, sent }
    if (this.candidate && !this.candidate.log.terminal) this.requestPark(this.candidate)
    return this.flush()
  }

  cancelPictures() { this.pictures.cancel() }

  private pictureScene(scope: Scope, seen: bigint) {
    const scene = same(this.serving?.log.scope, scope) ? this.serving : this.candidate
    check(scene?.binding && !scene.rejected && same(scene.log.scope, scope) && scene.binding.serial <= seen, 'answer', 'pictureScope')
    return scene
  }

  private requestPicture(q: Body<'PictureRequest'>, seen: bigint) {
    const scene = this.pictureScene(q.scope, seen)
    this.resources.issue(q.request)
    this.pictures.ask(q, scene.inputs)
    this.watchOpening()
  }

  // While a candidate waits for pixels the pull and receipt timers own liveness.
  private watchOpening() {
    const c = this.candidate
    if (!c?.binding || c.rejected) return
    if (this.pictures.waiting(c.binding.quote.scope)) {
      c.cancel?.()
      c.cancel = undefined
    } else c.cancel ??= this.port.watch('stage', c.log.command)
  }

  private flush() {
    if (!this.port.usable()) return false
    const p = this.pending
    if (!this.negotiated || !p || this.candidate || this.parks.size || this.closing) return true
    const { spec: { policy, pictures, sequences, ...spec }, sent } = p
    const inputs = new Map<bigint, [number, number]>()
    const bindings = Object.entries(pictures ?? {}).map(([layerId, raster]) => {
      if (!raster) return { layerId, picture: null }
      const { key, width, height, frame } = raster
      inputs.set(key, [width, height])
      return { layerId, picture: { key, width, height, frame: frame ?? null } }
    })
    const { view, revision, output, requireHardware } = spec
    const command = this.stageId + 1n
    try {
      if (this.send({ kind: 'Stage', body: {
        ...spec, pictures: bindings,
        sequences: Object.entries(sequences ?? {}).map(([layerId, sequence]) => ({ layerId, sequence })),
        command, delivery: this.host.launch.delivery,
        policy: { ...policy, gpuTimeoutMs: Number(policy.gpuTimeoutMs) },
      } }) === undefined) return false
    } catch (error) {
      if (!(error instanceof WireError)) throw error
      this.pending = undefined
      this.host.event({ kind: 'Unsent', view, revision, error })
      return false
    }
    this.pending = undefined
    this.stageId = command
    const log: Attempt = { command, view, revision, complete: false, terminal: this.failure }
    this.attempts.push(log)
    this.candidate = { inputs, log, hardware: requireHardware, output, cancel: this.port.watch('stage', command) }
    sent?.(command)
    return this.port.usable()
  }

  park() {
    if (!this.open()) return false
    this.pending = undefined
    if (this.candidate) this.requestPark(this.candidate)
    if (this.serving) this.requestPark(this.serving)
    return this.port.usable()
  }

  private requestPark(scene: Scene) {
    const stage = scene.log.command
    for (const p of this.parks.values()) if (p.stage === stage) return
    const target = scene === this.serving && scene.log.scope ? { scope: scene.log.scope } : { stageCommand: stage }
    const command = ++this.parkId
    const park = { command, target }
    const serial = this.send({ kind: 'Park', body: park })
    if (serial !== undefined) this.parks.set(command, { stage, serial, cancel: this.port.watch('park', command) })
  }

  observe(sample: Omit<Body<'Observe'>, 'scope'>) {
    const scope = this.serving?.log.scope ?? this.candidate?.log.scope
    return !!scope && this.open() && this.send({ kind: 'Observe', body: { ...sample, scope } }) !== undefined && this.port.usable()
  }

  fault(body: Body<'Fault'>) {
    if (!this.open() || !this.negotiated) return false
    const scenes = [this.serving, this.candidate].filter((s): s is Scene =>
      !!s && (!body.scope || same(s.log.scope, body.scope)))
    if (body.scope && !scenes.length) return false
    if (this.send({ kind: 'Fault', body }) === undefined) return false
    for (const s of scenes) s.log.terminal ??= { kind: 'Fault', body }
    return this.port.usable()
  }

  shutdown(reason: string) {
    if (!this.open()) return false
    this.pending = undefined
    this.closing = { reason, command: 1n }
    if (this.negotiated) this.stop()
    return this.port.usable()
  }

  private stop() {
    const body = this.closing
    if (body && this.send({ kind: 'Shutdown', body }) !== undefined) this.port.watch('shutdown', body.command)
  }

  checkBye() {
    if (this.serving || this.candidate || this.parks.size) return new WireError('graph', 'bye')
  }

  private match({ command, scope }: { command: bigint, scope: Scope }) {
    const scene = this.candidate
    check(scene && scene.log.command === command && scope.view === scene.log.view && scope.revision === scene.log.revision
      && (!scene.log.scope || same(scene.log.scope, scope)), 'graph', 'candidate')
    return scene
  }

  private identify(scene: Scene, scope: Scope) {
    if (scene.log.scope) return
    check(scope.session > this.session, 'graph', 'session')
    this.session = scope.session
    scene.log.scope = scope
  }

  private planned(p: Body<'Planned'>) {
    const c = this.match(p)
    check(!c.log.scope && p.plan > 0n && c.output === p.output && c.hardware === p.requireHardware, 'graph', 'quote')
    this.identify(c, p.scope)
    c.planRequest = p.request
    const result = this.resources.plan(p, this.serving?.log.scope)
    if (result && 'reason' in result) c.log.planDenial = result
    else c.binding = result
  }

  private ready(r: Body<'Ready'>, seen: bigint) {
    check(!this.serving && r.outputSet > this.set, 'binding', 'outputSet')
    const c = this.match(r)
    check(!c.rejected, 'graph', 'rejected')
    const b = c.binding
    check(b && b.quote.plan === r.plan && b.count === r.outputCount && b.body.decoderThreads === r.decoderThreads,
      'binding', 'ready')
    check(b.serial <= seen, 'answer', 'grant')
    c.cancel?.()
    c.planRequest = undefined
    this.set = r.outputSet
    c.set = r.outputSet
    this.candidate = undefined
    this.serving = c
  }

  private withdraw(w: Body<'Withdrawn'>) {
    if (w.kind === 'picture') {
      this.pictures.withdraw(w)
      return this.watchOpening()
    }
    if (w.kind === 'capacity') return this.resources.withdraw(w)
    const c = this.candidate
    check(c && c.planRequest === w.request && same(c.log.scope, w.scope), 'answer', 'withdrawn')
    c.planRequest = undefined
    const binding = c.binding
    c.binding = undefined
    this.resources.close(binding)
  }

  private publication(p: Body<'Inspection'>) {
    const s = this.serving
    check(s?.binding && same(s.log.scope, p.scope) && s.set === p.publication.outputSet, 'binding', 'outputSet')
    return s.binding
  }

  picture({ body }: Header<'Picture'>, size: bigint) {
    const binding = this.publication(body)
    this.resources.admit(binding, body.publication)
    const outputs = binding.pool.outputs
    check(outputs.kind === 'bytes' && size === binding.quote.outputBytes, 'payload', 'payloadBytes')
    return outputs.views[body.publication.output]
  }

  private reject(m: Message<'Refused' | 'Invalid'>) {
    const c = this.match(m.body)
    check(!c.rejected, 'graph', 'rejection')
    if (m.body.scope.session) this.identify(c, m.body.scope)
    c.cancel?.()
    c.rejected = true
    c.log.terminal ??= message<'Invalid' | 'Refused'>(m)
    if (!m.body.scope.session) {
      c.log.scope = m.body.scope
      this.finish(c, m.body.scope)
    }
    return c.log.planDenial
  }

  private ended(e: Body<'Ended'>) {
    check(e.scope.session, 'graph', 'session')
    const s = this.serving
    const scene = s && s.log.command === e.command && same(s.log.scope, e.scope) ? s : this.match(e)
    this.identify(scene, e.scope)
    check(!this.pictures.waiting(e.scope), 'answer', 'ended')
    this.resources.end(e.scope, scene === s ? this.candidate?.binding : undefined)
    scene.log.terminal ??= { kind: 'Ended', body: e }
    scene.log.complete = true
    scene.log.finalCounters = e.finalCounters
    delete scene.log.progress
    this.finish(scene, e.scope)
    return scene.log.planDenial
  }

  private finish(scene: Scene, scope: Scope) {
    scene.cancel?.()
    if (scene === this.serving) this.serving = undefined
    else this.candidate = undefined
    for (const [command, p] of this.parks) {
      if (p.stage === scene.log.command) p.due = { scope, command, retiredOutputSet: scene.set ?? null }
    }
    this.resources.close(scene.binding)
  }

  record(h: Exclude<WorkerHeader, Header<'Bye' | 'ProtocolError'>>, bytes: Uint8Array | null) {
    if (h.kind === 'HelloAck') {
      const shutdownPending = !!this.closing
      this.negotiated = true
      const { maxHeaderBytes, maxPayloadBytes } = this.host.launch
      this.host.event({ kind: h.kind, body: { ...h.body, limits: { maxHeaderBytes, maxPayloadBytes } } })
      if (shutdownPending) this.stop()
      return this.flush()
    }
    // A crossing park cannot force receipts ahead of records already in flight.
    const due = Array.from(this.parks.values()).find(p => p.due && p.serial <= h.seen)?.due
    if (due) check(h.kind === 'Parked' && h.body.command === due.command, 'graph', 'batch')
    switch (h.kind) {
      case 'PictureRequest': return this.requestPicture(h.body, h.seen)
      case 'PictureOwner': {
        const scene = this.pictureScene(h.body.scope, h.seen)
        this.pictures.move(h.body, scene.inputs)
        return this.watchOpening()
      }
      case 'PictureReceived':
        this.pictures.received(h.body.request, h.seen)
        return this.watchOpening()
      case 'Planned': this.planned(h.body); break
      case 'Ready': this.ready(h.body, h.seen); break
      case 'Invalid': this.reject(h); break
      case 'Refused': {
        const planDenial = this.reject(h)
        if (!this.failure) this.host.event({ kind: h.kind, body: h.body, planDenial })
        return this.flush()
      }
      case 'Ended': {
        const planDenial = this.ended(h.body)
        this.host.event({ kind: h.kind, body: h.body, planDenial })
        return this.flush()
      }
      case 'Capacity': {
        const b = this.serving?.binding
        check(b && same(b.quote.scope, h.body.scope), 'answer', 'scope')
        return this.resources.capacity(h.body, b, h.seen)
      }
      case 'Withdrawn': return this.withdraw(h.body)
      case 'Retired': return this.resources.retire(h.body, same(this.serving?.log.scope, h.body.scope)
        ? this.serving?.binding : this.candidate?.binding)
      case 'SourceFailed':
        check(this.serving && same(this.serving.log.scope, h.body.scope), 'graph', 'source')
        break
      case 'Progress':
        check(this.serving && same(this.serving.log.scope, h.body.scope), 'graph', 'progress')
        this.serving.log.progress = h.body
        break
      case 'Picture': case 'Inspection':
        return this.host.event(this.resources.publish(this.publication(h.body), h.body, bytes))
      case 'Parked':
        check(due && same(due.scope, h.body.scope) && due.retiredOutputSet === h.body.retiredOutputSet, 'graph', 'parked')
        this.parks.get(due.command)?.cancel()
        this.parks.delete(due.command)
        break
    }
    if (!this.failure) this.host.event(message<typeof h.kind>(h))
    this.flush()
  }

  failed(event: Failed) {
    this.cancelPictures()
    this.failure = event
    this.pending = undefined
    for (const scene of [this.serving, this.candidate]) if (scene) scene.log.terminal ??= event
  }

  dispose() {
    this.pictures.clear()
    this.resources.close(this.candidate?.binding)
    this.resources.close(this.serving?.binding)
    this.candidate = this.serving = undefined
    this.parks.clear()
    return this.resources.finish()
  }
}
