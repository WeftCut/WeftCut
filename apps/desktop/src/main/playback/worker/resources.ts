import { maxSoftwareThreads } from '../wire/model'
import { WireError, type Body, type Intent, type Scope, type Violation } from '../wire'
import type { Archive, Denial, Event, Grant, Host, Lease, Outputs } from './contract'

type Quote = Body<'Planned'>
type Slot = Quote['slots'][number]
type Publication = Body<'Picture'>['publication']
type Send = (intent: Intent) => bigint | undefined

export function same(a: Scope | undefined, b: Scope) {
  return a?.session === b.session && a.view === b.view && a.revision === b.revision
}

export function check(ok: unknown, violation: Violation, path: string): asserts ok {
  if (!ok) throw new WireError(violation, path)
}

function matches(a: Slot | undefined, b: Slot) {
  return a?.slot === b.slot && a.sourceKind === b.sourceKind && a.width === b.width && a.height === b.height
    && a.codedPixels === b.codedPixels && a.inputBytes === b.inputBytes
}

export interface Binding {
  quote: Quote
  fixed: Lease
  body: Body<'Grant'>
  pool: Pool
  count: number
  serial: bigint
}

interface Pool {
  scope: Scope
  outputs: Outputs
  readers: Map<number, Publication>
  retired: boolean
}

interface Lane {
  scope: Scope
  request: bigint
  serial: bigint
  ids: bigint[]
}

function invalid(detail: string): Denial {
  return { reason: 'resource', detail }
}

function overlaps(a: Uint8Array, b: Uint8Array) {
  return a.buffer === b.buffer && a.byteOffset < b.byteOffset + b.byteLength && b.byteOffset < a.byteOffset + a.byteLength
}

/** Questions stay reversible beyond pipe acknowledgement. A pool can outlive
 * both the graph and the pipe. */
export class Resources {
  private request = 0n
  private credit = 0n
  private reservation = 0n
  private proposedSet = 0n
  private ticket = 0n
  private readonly credits = new Map<bigint, { scope: Scope, lease: Lease }>()
  private readonly retired = new Map<bigint, Scope>()
  private readonly lanes = new Map<boolean, Lane>()
  private readonly pools = new Set<Pool>()

  constructor(private readonly host: Host, private readonly send: Send) {}

  acknowledged() { this.retired.clear() }

  issue(request: bigint) {
    check(request > this.request, 'answer', 'request')
    this.request = request
  }

  private describe(p: Quote, o: Outputs): Body<'Grant'>['outputs'] | Denial {
    const { mode, delivery, maxPayloadBytes } = this.host.launch
    const expected = mode === 'inspection' ? 'inspection' : delivery
    if (o.kind !== expected) return invalid('Output kind does not match launch')
    const outputSet = ++this.proposedSet
    if (o.kind === 'inspection') return { kind: 'inspection', count: 1, outputSet }

    const { width, height, outputBytes } = p
    if (!width || !height) return invalid('Empty viewer dimensions')
    if (p.output !== 'rgba8') return invalid('Viewer requires RGBA8')
    if (BigInt(width) * BigInt(height) * 4n !== outputBytes) return invalid('Incorrect packed output size')
    const count = o.kind === 'bytes' ? o.views.length : o.kind === 'shared-iosurface' ? o.count : o.handles.length
    if (!Number.isInteger(count) || count < 1 || count > 65535) return invalid('Output count outside 1..65535')
    const viewer = { outputSet, width, height, format: 'rgba8' as const }
    if (o.kind === 'bytes') {
      if (outputBytes > maxPayloadBytes) return invalid('Output exceeds payload limit')
      const used: Uint8Array[] = []
      for (const pool of this.pools) if (pool.outputs.kind === 'bytes') used.push(...pool.outputs.views)
      for (const view of o.views) {
        if (BigInt(view.byteLength) !== outputBytes) return invalid('View size differs from quote')
        if (used.some(v => overlaps(v, view))) return invalid('Overlapping output views')
        used.push(view)
      }
      return { ...viewer, kind: 'bytes', count, alpha: 'straight', bytesPerOutput: outputBytes,
        reservationIds: o.views.map(() => ++this.reservation) }
    }
    if (!p.requireHardware) return invalid('Shared outputs require hardware')
    if (o.kind === 'shared-iosurface') {
      const reservationIds = Array.from({ length: count }, () => ++this.reservation)
      o.send(reservationIds)
      return { ...viewer, kind: o.kind, alpha: 'premultiplied', reservationIds }
    }
    const { handles, adapterLuid, ownerPid } = o
    if (!p.adapterLuid) return invalid('Missing quoted adapter')
    if (adapterLuid !== p.adapterLuid) return invalid('Adapter differs from quote')
    if (!/^[0-9a-f]{8}:[0-9a-f]{8}$/.test(adapterLuid)) return invalid('Invalid adapter LUID')
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid > 0xffffffff) return invalid('Invalid owner PID')
    if (handles.some(id => id <= 0n || id >= 1n << 64n)) return invalid('Invalid shared handle')
    const unique = new Set(handles)
    if (unique.size !== handles.length) return invalid('Duplicate shared handle')
    for (const pool of this.pools) {
      if (pool.outputs.kind === 'shared-d3d11' && pool.outputs.handles.some(id => unique.has(id))) {
        return invalid('Shared handle still in use')
      }
    }
    return { ...viewer, kind: 'shared-d3d11', adapterLuid, handles, ownerPid, alpha: 'premultiplied',
      reservationIds: handles.map(() => ++this.reservation) }
  }

  private bind(p: Quote, g: Grant, existing: Map<bigint, Lease>): Omit<Binding, 'serial'> | Denial {
    const { scope, command, request, plan, slots } = p
    const { decoderThreads, softwareThreads, maxActiveDecoders, allowSpare, retainedCredits, fixed } = g
    const fits = (n: number) => Number.isInteger(n) && (slots.length ? n > 0 && n <= slots.length : n === 0)
    if (!fits(decoderThreads)) return invalid('Decoder threads outside quoted slot range')
    if (!Number.isInteger(softwareThreads) || softwareThreads < 1 || softwareThreads > maxSoftwareThreads)
      return invalid('Software threads outside decoder range')
    if (!fits(maxActiveDecoders)) return invalid('Active decoders outside quoted slot range')
    if (allowSpare && !p.preparationPossible) return invalid('Spare without preparation')
    if (new Set(retainedCredits).size !== retainedCredits.length) return invalid('Repeated retained credit')
    if (retainedCredits.some(id => !existing.has(id))) return invalid('Retained credit not offered')
    const outputs = this.describe(p, g.outputs)
    if ('reason' in outputs) return outputs
    const count = outputs.kind === 'inspection' ? outputs.count : outputs.reservationIds.length
    const body = { scope, command, request, plan, decoderThreads, softwareThreads, maxActiveDecoders, allowSpare,
      retainedCredits, outputs, fixedReservation: ++this.reservation }
    const pool: Pool = { scope, outputs: g.outputs, readers: new Map(), retired: false }
    return { quote: p, fixed, body, count, pool }
  }

  plan(p: Quote, serving?: Scope): Binding | Denial | undefined {
    this.issue(p.request)
    const { scope, command, request, plan } = p
    const existing = new Map<bigint, Lease>()
    for (const { slot, credit } of p.retained) {
      const loan = this.credits.get(credit)
      if (loan && same(serving, loan.scope) && p.slots[slot]?.slot === slot) existing.set(credit, loan.lease)
    }
    const decision = this.host.governor.plan(p, new Map(existing))
    let denial: Denial
    if ('reason' in decision) denial = decision
    else {
      let accepted = false
      try {
        const binding = this.bind(p, decision, existing)
        if ('reason' in binding) denial = binding
        else {
          const serial = this.send({ kind: 'Grant', body: binding.body })
          if (serial === undefined) return
          accepted = true
          this.pools.add(binding.pool)
          return { ...binding, serial }
        }
      } finally {
        if (!accepted) {
          decision.fixed.release()
          decision.outputs.lease.release()
        }
      }
    }
    const { reason, detail } = denial
    if (this.send({ kind: 'DenyPlan', body: { scope, command, request, plan, reason, detail } }) !== undefined) {
      return denial
    }
  }

  capacity(q: Body<'Capacity'>, b: Binding, seen: bigint) {
    const { scope, request, spare, slots } = q
    check(q.plan === b.quote.plan && slots.length && (!spare || (b.body.allowSpare && slots.length === 1))
      && new Set(slots.map(s => s.slot)).size === slots.length && slots.every(s => matches(b.quote.slots[s.slot], s)),
    'answer', 'capacity')
    this.issue(request)
    const previous = this.lanes.get(spare)
    check(!previous || previous.serial <= seen, 'answer', 'lane')
    const answer = this.host.governor.capacity(q)
    const loans = Array.isArray(answer) ? answer : []
    const ids = loans.length === slots.length ? loans.map(() => ++this.credit) : []
    const decision = ids.length ? { granted: ids }
      : { denied: Array.isArray(answer) ? invalid('Capacity lease count differs from request') : answer }
    let accepted = false
    try {
      const serial = this.send({ kind: 'CapacityAnswer', body: { scope, request, decision } })
      if (serial !== undefined) {
        this.lanes.set(spare, { scope, request, serial, ids })
        ids.forEach((id, i) => this.credits.set(id, { scope, lease: loans[i] }))
        accepted = ids.length > 0
      }
    } finally {
      if (!accepted) for (const loan of loans) loan.release()
    }
  }

  withdraw(w: Body<'Withdrawn'>) {
    for (const [lane, q] of this.lanes) {
      if (w.request !== q.request || !same(q.scope, w.scope)) continue
      this.lanes.delete(lane)
      for (const id of q.ids) this.drop(id)
      return
    }
    throw new WireError('answer', 'withdrawn')
  }

  private drop(id: bigint) {
    const loan = this.credits.get(id)
    this.credits.delete(id)
    loan?.lease.release()
  }

  retire(t: Body<'Retired'>, binding?: Binding) {
    // Check the whole record before giving any resource back.
    for (const id of t.fixedReservations) {
      check(binding && same(binding.quote.scope, t.scope) && binding.body.fixedReservation === id, 'credits', 'fixed')
    }
    for (const id of t.credits) {
      check(same(this.credits.get(id)?.scope ?? this.retired.get(id), t.scope), 'credits', 'holder')
    }
    for (const id of t.credits) {
      this.retired.set(id, t.scope)
      this.drop(id)
    }
  }

  end(scope: Scope, next?: Binding) {
    const approved = new Set(next?.body.retainedCredits)
    for (const [id, loan] of this.credits) {
      if (!same(loan.scope, scope)) continue
      check(next && approved.has(id), 'credits', 'ended')
      loan.scope = next.quote.scope
    }
    for (const [lane, q] of this.lanes) if (same(q.scope, scope)) this.lanes.delete(lane)
  }

  close(binding?: Binding) {
    if (!binding) return
    binding.pool.retired = true
    binding.fixed.release()
    this.collect(binding.pool)
  }

  private collect(pool: Pool) {
    if (pool.retired && !pool.readers.size && this.pools.delete(pool)) pool.outputs.lease.release()
  }

  finish(): Archive['retained'] {
    for (const id of this.credits.keys()) this.drop(id)
    this.lanes.clear()
    this.retired.clear()
    return Array.from(this.pools).flatMap(pool =>
      Array.from(pool.readers.values(), publication => ({ scope: pool.scope, publication })))
  }

  admit(b: Binding, pub: Publication) {
    check(pub.output < b.count && pub.ticket > this.ticket && !b.pool.readers.has(pub.output), 'binding', 'publication')
  }

  publish(b: Binding, body: Body<'Inspection'> | Body<'Picture'>, bytes: Uint8Array | null): Event {
    const { publication } = body
    const { epoch, outputSet, output, ticket } = publication
    this.admit(b, publication)
    this.ticket = ticket
    if (!('delivery' in body)) return { kind: 'Inspection', body }
    const { pool } = b
    pool.readers.set(output, publication)
    const release = () => {
      if (pool.readers.get(output) !== publication) return
      pool.readers.delete(output)
      if (pool.retired) this.collect(pool)
      else this.send({ kind: 'Release', body: { scope: pool.scope, epoch, outputSet, output, ticket } })
    }
    return { kind: 'Picture', body, release, bytes: body.delivery === 'bytes' ? bytes ?? undefined : undefined }
  }
}
