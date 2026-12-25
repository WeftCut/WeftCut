import { WireError, type Body, type Header, type Intent, type Message, type Scope, type WorkerHeader } from '../wire'
import { maxSupplyBytes } from '../wire/codec'
import type { Attempt, Event, Failed, Host, Spec, Worker } from './contract'
import { check, Resources, same, type Binding } from './resources'

interface Pending {
  spec: Spec
  sent?: () => void
  bindings: Body<'Stage'>['pictures']
  inputs: Map<bigint, Body<'Supply'>>
  requests?: Body<'Supply'>[]
}

type Unsent = Extract<Event, { kind: 'Unsent' }>

interface Scene {
  probe?: Pending
  log: Attempt
  output: Spec['output']
  hardware: boolean
  rejected?: boolean
  planRequest?: bigint
  binding?: Binding
  set?: bigint
  cancel(): void
}

interface Receipt {
  stage: bigint
  serial: bigint
  due?: Body<'Parked'>
  cancel(): void
}

export interface Port {
  send(intent: Intent, payload?: Uint8Array): bigint | undefined
  watch(operation: 'stage' | 'park' | 'shutdown', command: bigint): () => void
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
  private pulling?: () => void
  private uploading?: { owner: Pending, header: Body<'Supply'>, serial: bigint, cancel(): void }
  private candidate?: Scene
  private serving?: Scene
  private readonly parks = new Map<bigint, Receipt>()
  readonly attempts: Attempt[] = []

  constructor(private readonly host: Host, private readonly port: Port) {
    this.resources = new Resources(host, intent => this.send(intent))
  }

  private send(intent: Intent, payload?: Uint8Array) {
    const serial = this.port.send(intent, payload)
    // Every accepted send sees all deliveries through this callback.
    if (serial !== undefined) this.resources.acknowledged()
    return serial
  }

  private open() { return this.port.usable() && !this.closing }

  stage(spec: Spec, sent?: () => void) {
    if (!this.open()) return false
    this.cancelPull()
    const inputs = new Map<bigint, Body<'Supply'>>()
    const bindings = Object.entries(spec.pictures ?? {}).map(([layerId, raster]) => {
      if (!raster) return { layerId, picture: null }
      const { key, width, height, frame } = raster
      const input = { key, width, height }
      inputs.set(key, input)
      return { layerId, picture: { ...input, frame: frame ?? null } }
    })
    this.pending = { spec, sent, inputs, bindings }
    if (this.candidate && !this.candidate.log.terminal) this.requestPark(this.candidate)
    return this.flush()
  }

  private unsent(p: Pending, error: WireError, picture?: Unsent['picture']): false {
    this.pending = undefined
    const { view, revision } = p.spec
    this.host.event({ kind: 'Unsent', view, revision, error, picture })
    return false
  }

  cancelPull() {
    this.pulling?.()
    this.pulling = undefined
  }

  private missing(body: Body<'Refused'>, keys: bigint[]) {
    const c = this.match(body)
    const p = c.probe
    check(p && !body.scope.session && keys.length, 'answer', 'missingKeys')
    p.requests = keys.map((key, i) => {
      const input = p.inputs.get(key)
      check(input && (!i || keys[i - 1] < key), 'answer', 'missingKeys')
      return input
    }).reverse()
    this.finish(c, body.scope)
    this.attempts.pop()
    if (!this.parks.size) this.pending = p
    return this.flush()
  }

  private pull(p: Pending, header: Body<'Supply'>) {
    const { key, width, height } = header
    const expected = BigInt(width) * BigInt(height) * 4n
    const reject = (error: NonNullable<Unsent['picture']>['error'], cause = new WireError('payload', 'pictures.' + key)) =>
      this.unsent(p, cause, { key, error })
    if (expected > maxSupplyBytes) return reject('bytes')
    if (expected > (this.host.launch.storeBytes ?? 0n)) return reject('full')

    const request = new AbortController()
    const cancel = this.host.after(this.host.deadlines.graph, () => {
      this.cancelPull()
      reject('timeout')
    })
    this.pulling = () => { cancel(); request.abort() }
    const finish = (bytes: Uint8Array | null) => {
      if (request.signal.aborted) return
      cancel()
      this.pulling = undefined
      if (!bytes) return reject('unavailable')
      if (BigInt(bytes.byteLength) !== expected) return reject('length')
      try {
        const serial = this.send({ kind: 'Supply', body: header }, bytes)
        if (serial !== undefined) {
          this.uploading = { owner: p, header, serial, cancel: this.port.watch('stage', this.stageId + 1n) }
        }
      } catch (error) {
        if (!(error instanceof WireError)) throw error
        return reject('bytes', error)
      }
    }
    let result
    try { result = this.host.pullPicture?.(header, request.signal) ?? null }
    catch { result = null }
    if (result instanceof Uint8Array || result === null) finish(result)
    else result.then(finish, () => finish(null))
    return this.port.usable()
  }

  private supplied(result: Body<'Supplied'>, seen: bigint) {
    const upload = this.uploading
    check(upload && upload.header.key === result.key && upload.serial <= seen, 'answer', 'supplied')
    upload.cancel()
    this.uploading = undefined
    if (result.error && this.pending === upload.owner) {
      return this.unsent(upload.owner, new WireError('payload', 'pictures.' + result.key), result)
    }
    return this.flush()
  }

  private flush() {
    if (!this.port.usable()) return false
    const p = this.pending
    if (!this.negotiated || !p || this.pulling || this.uploading || this.candidate || this.parks.size || this.closing) return true
    const request = p.requests?.pop()
    if (request) return this.pull(p, request)
    const { spec: { policy, pictures: _pictures, ...spec }, sent } = p
    const { view, revision, output, requireHardware } = spec
    const command = this.stageId + 1n
    try {
      if (this.host.launch.storeBytes || p.inputs.size) {
        if (this.send({ kind: 'Retain', body: { keys: [...p.inputs.keys()] } }) === undefined) return false
      }
      if (this.send({ kind: 'Stage', body: {
        ...spec, pictures: p.bindings, command, delivery: this.host.launch.delivery,
        policy: { ...policy, gpuTimeoutMs: Number(policy.gpuTimeoutMs) },
      } }) === undefined) return false
    } catch (error) {
      if (!(error instanceof WireError)) throw error
      return this.unsent(p, error)
    }
    this.pending = undefined
    this.stageId = command
    const log: Attempt = { command, view, revision, complete: false, terminal: this.failure }
    this.attempts.push(log)
    this.candidate = { probe: p.requests ? undefined : p, log, hardware: requireHardware, output, cancel: this.port.watch('stage', command) }
    if (!p.requests) sent?.()
    return this.port.usable()
  }

  park() {
    if (!this.open()) return false
    this.cancelPull()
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
    this.cancelPull()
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

  private ready(r: Body<'Ready'>) {
    check(!this.serving && r.outputSet > this.set, 'binding', 'outputSet')
    const c = this.match(r)
    check(!c.rejected, 'graph', 'rejected')
    const b = c.binding
    check(b && b.quote.plan === r.plan && b.count === r.outputCount && b.body.decoderThreads === r.decoderThreads,
      'binding', 'ready')
    c.cancel()
    c.planRequest = undefined
    this.set = r.outputSet
    c.set = r.outputSet
    this.candidate = undefined
    c.probe = undefined
    this.serving = c
  }

  private withdraw(w: Body<'Withdrawn'>) {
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
    c.cancel()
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
    this.resources.end(e.scope, scene === s ? this.candidate?.binding : undefined)
    scene.log.terminal ??= { kind: 'Ended', body: e }
    scene.log.complete = true
    scene.log.finalCounters = e.finalCounters
    delete scene.log.progress
    this.finish(scene, e.scope)
    return scene.log.planDenial
  }

  private finish(scene: Scene, scope: Scope) {
    scene.cancel()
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
      case 'Supplied': return this.supplied(h.body, h.seen)
      case 'Planned': this.planned(h.body); break
      case 'Ready': this.ready(h.body); break
      case 'Invalid': this.reject(h); break
      case 'Refused': {
        const reason = h.body.reason
        if (typeof reason === 'object' && 'refused' in reason && typeof reason.refused === 'object'
          && 'missingKeys' in reason.refused) return this.missing(h.body, reason.refused.missingKeys)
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
    this.cancelPull()
    this.failure = event
    this.pending = undefined
    for (const scene of [this.serving, this.candidate]) if (scene) scene.log.terminal ??= event
  }

  dispose() {
    this.resources.close(this.candidate?.binding)
    this.resources.close(this.serving?.binding)
    this.candidate = this.serving = undefined
    this.uploading = undefined
    this.parks.clear()
    return this.resources.finish()
  }
}
