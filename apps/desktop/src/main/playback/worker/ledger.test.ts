import { expect, test, vi } from 'vitest'
import { encode } from '../wire'
import { maxSoftwareThreads } from '../wire/model'
import {
  Bank, bound, capacity, ceilings, denial, ended, inspection, invalid, launch, next, park, picture, plan,
  problem, progress, ready, refused, replacement, retired, rig, sample, scope, spec, voidPlan, withdrawal,
} from './testing/scripted'

test.each([false, true])('plan and both capacity lanes roll back, acknowledged=%s', acknowledged => {
  const r = rig()
  const { child, bank, app } = r
  r.quote()
  child.send('Withdrawn', voidPlan, child.sent - BigInt(!acknowledged))
  bank.check()
  child.send('Ended', ended)
  app.stage({ ...spec, revision: next.revision })
  child.send('Planned', replacement)
  child.send('Ready', bound)
  const q = { ...capacity, scope: next, request: 4n }
  child.send('Capacity', q)
  const seen = child.sent
  child.send('Capacity', { ...q, request: 5n, spare: true, slots: q.slots.slice(1) }, seen - 1n)
  for (const request of [4n, 5n]) child.send('Withdrawn', { ...withdrawal, scope: next, request }, acknowledged ? child.sent : seen - 1n)
  expect(bank.counts()).toEqual([1, 1, 0, 0, 1, 1, 1])
  child.send('Capacity', { ...q, request: 6n })
  expect(child.of('CapacityAnswer').map(a => a.body.decision)).toEqual([{ granted: [1n, 2n] }, { granted: [3n] }, { granted: [4n, 5n] }])
  child.send('Retired', { ...retired, scope: next, credits: [4n, 5n] })
  child.send('Ended', { ...ended, scope: next, command: 2n })
  expect(r.failures()).toEqual([])
  bank.check()
})

test('only surviving approvals transfer and only the final holder returns the original loan', () => {
  const r = rig()
  const { child, bank, app } = r
  r.serve()
  child.send('Capacity', capacity)
  app.stage({ ...spec, revision: next.revision })
  child.send('Planned', { ...replacement, retained: retired.credits.map((credit, slot) => ({ credit, slot, owner: 3n })) })
  const grants = child.of('Grant').map(g => g.body)
  expect(grants[1].retainedCredits).toEqual(retired.credits)
  const ids = grants.flatMap(g => [g.fixedReservation, ...(g.outputs.kind === 'inspection' ? [] : g.outputs.reservationIds)])
  expect(ids.every(id => id > 0n) && new Set(ids).size === ids.length).toBe(true)
  const rollback = { ...retired, credits: [2n] }
  child.send('Retired', rollback)
  child.send('Retired', rollback)
  child.send('Retired', { ...retired, credits: [], fixedReservations: [grants[0].fixedReservation] })
  expect(bank.counts()).toEqual([0, 0, 0, 1, 0, 0])
  child.send('Ended', ended)
  expect(bank.counts()).toEqual([1, 1, 0, 1, 0, 0])
  child.send('Retired', { ...retired, scope: next, credits: [1n] })
  child.send('Ended', { ...ended, scope: next, command: 2n })
  bank.check()
  expect(r.failures()).toEqual([])
})

test('newest wins through command park, crossing Ready, retirement and receipt', () => {
  const r = rig()
  const { child, app } = r
  r.serve()
  app.stage({ ...spec, revision: next.revision })
  child.send('Planned', replacement)
  const before = child.sent
  for (let revision = 13n; revision <= 100n; revision++) app.stage({ ...spec, revision })
  expect(child.of('Park').map(h => h.body)).toEqual([{ command: 1n, target: { stageCommand: 2n } }])
  app.observe(sample)
  expect(child.of('Observe')[0].body.scope).toEqual(scope)
  child.send('Ended', ended, before)
  child.send('Ready', bound, before)
  child.send('Ended', { ...ended, command: 2n, scope: next })
  expect(child.of('Stage').map(h => h.body.revision)).toEqual([11n, 12n])
  child.send('Parked', { ...park, scope: next, retiredOutputSet: bound.outputSet })
  expect(child.of('Stage').map(h => h.body.revision)).toEqual([11n, 12n, 100n])
  expect(r.events.map(e => e.kind)).toEqual(['HelloAck', 'Planned', 'Ready', 'Planned', 'Ended', 'Ready', 'Ended', 'Parked'])
  r.bank.check()
})

test('repeated park sends one command even across Ready and Ended', () => {
  const r = rig()
  r.quote()
  const { app, child } = r
  const prior = child.sent
  app.park()
  child.send('Ready', ready, prior)
  const first = child.sent
  app.park()
  child.send('Ended', { ...ended, reason: 'shutdown' }, first)
  app.park()
  child.send('Parked', park, first)
  expect(child.of('Park').map(h => h.body)).toEqual([{ command: 1n, target: { stageCommand: 1n } }])
  expect(r.failures()).toEqual([])
  expect(app.stage(spec)).toBe(true)
  expect(child.of('Stage')).toHaveLength(2)
})

test('session-zero rejection crosses park while old progress can still arrive', () => {
  const r = rig()
  r.serve()
  const { child, app } = r
  app.stage({ ...spec, revision: next.revision })
  const prior = child.sent
  app.park()
  const target = { ...next, session: 0n }
  child.send('Invalid', { ...invalid, command: 2n, scope: target }, prior)
  child.send('Progress', progress, prior)
  child.send('Parked', { ...park, scope: target, retiredOutputSet: null })
  child.send('Ended', ended)
  child.send('Parked', { ...park, command: 2n })
  expect(r.events.map(e => e.kind).slice(-5)).toEqual(['Invalid', 'Progress', 'Parked', 'Ended', 'Parked'])
  expect(r.failures()).toEqual([])
  r.bank.check()
})

test('late operations cross only an unseen end and duplicate returns never escape', () => {
  const r = rig()
  r.serve()
  const { app, child } = r
  child.send('Picture', picture)
  const prior = child.sent
  const p = r.pictures()[0]
  expect(p.bytes).toBe(r.bank.views[0])
  expect(app.observe({ ...sample, epoch: 9n })).toBe(true)
  p.release()
  p.release()
  expect(app.fault(problem)).toBe(true)
  app.park()
  child.send('Ended', ended, prior)
  child.send('Parked', park)
  expect(app.observe(sample)).toBe(false)
  expect(app.fault(problem)).toBe(false)
  expect(child.of('Release').map(h => h.body)).toEqual([{ scope, epoch: 1n, ticket: 2n, outputSet: 51n, output: 0 }])
  expect(child.of('Fault').map(h => h.body)).toEqual([problem])
  expect(r.failures()).toEqual([])
  r.bank.check()
})

const shared = { ...launch, delivery: 'shared-d3d11' as const, maxPayloadBytes: 0n, pictureBytes: 0n }
test.each([launch, shared])('held $delivery output outlives its generation and process', config => {
  const r = rig({ launch: config })
  const { app, child, bank } = r
  r.serve()
  const isShared = config.delivery === 'shared-d3d11'
  if (isShared) expect(child.of('Grant')[0].body.outputs).toMatchObject({
    kind: 'shared-d3d11', alpha: 'premultiplied', ownerPid: 4200, adapterLuid: plan.adapterLuid, handles: [1n << 62n, 424n],
  })
  child.send('Picture', { ...picture, delivery: isShared ? 'shared-d3d11' : 'bytes' })
  expect(r.pictures()[0].bytes).toBe(isShared ? undefined : bank.views[0])
  app.stage({ ...spec, revision: next.revision, requireHardware: isShared })
  child.send('Planned', { ...replacement, delivery: config.delivery, requireHardware: isShared })
  child.send('Ended', ended)
  child.send('Ready', { ...bound, delivery: config.delivery })
  expect(bank.counts()).toEqual([1, 0, 0, 0])
  child.send('Ended', { ...ended, command: 2n, scope: next })
  child.exit(5)
  expect(r.archive().retained).toEqual([{ scope, publication: picture.publication }])
  expect(bank.counts()).toEqual([1, 0, 1, 1])
  r.pictures()[0].release()
  r.pictures()[0].release()
  expect(child.of('Release')).toHaveLength(0)
  bank.check()
})

test('truncation never publishes a partial loan', () => {
  const r = rig()
  r.serve()
  const bytes = encode('worker', { kind: 'Picture', body: picture, serial: 3n, seen: r.child.sent, worker: launch.worker },
    ceilings, Buffer.alloc(8, 7))
  r.child.stdout.write(bytes.subarray(0, -1))
  r.child.stdout.emit('end')
  expect(r.bank.views[0][0]).toBe(7)
  expect(r.failures()).toEqual([{ kind: 'truncated' }])
  expect(r.pictures()).toEqual([])
  expect(r.bank.counts()).toEqual([0, 0])
  r.child.exit(6)
  r.bank.check()
})

test('synchronous inspections need no release and observe can address opening', () => {
  const r = rig({ launch: { ...launch, mode: 'inspection' } })
  r.quote()
  expect(r.app.observe(sample)).toBe(true)
  expect(r.child.of('Observe')[0].body.scope).toEqual(scope)
  r.child.send('Ready', { ...ready, outputCount: 1 })
  r.child.send('Inspection', inspection)
  expect(r.events.at(-1)).toEqual({ kind: 'Inspection', body: inspection })
  expect(r.child.of('Release')).toHaveLength(0)
})

test('denials echo addresses and the first rejection survives the final report', () => {
  const r = rig({ governor: { plan: p => p.command === 1n ? r.bank.plan(p) : denial, capacity: () => denial } })
  r.serve()
  const { app, child } = r
  child.send('Capacity', capacity)
  expect(child.of('CapacityAnswer').map(h => h.body)).toEqual([{ request: 2n, scope, decision: { denied: denial } }])
  app.stage({ ...spec, revision: next.revision })
  child.send('Planned', replacement)
  expect(child.of('DenyPlan').map(h => h.body)).toEqual([{ command: 2n, scope: next, request: 3n, plan: plan.plan, ...denial }])
  const rejection = { ...refused, command: 2n, scope: next }
  child.send('Refused', rejection)
  child.send('Ended', { ...ended, command: 2n, scope: next })
  child.send('Progress', progress)
  const loop = { ...problem, scope: null }
  expect(app.fault(loop)).toBe(true)
  expect(child.of('Fault')[0].body).toEqual(loop)
  child.exit(5)
  expect(r.archive().attempts).toMatchObject([
    { complete: false, progress, terminal: { kind: 'Fault', body: loop } },
    { complete: true, finalCounters: ended.finalCounters, terminal: { kind: 'Refused', body: rejection } },
  ])
})

test.each([0, 1.5, maxSoftwareThreads + 1])('unwinds a grant of %s software threads before sending it', softwareThreads => {
  const bank = new Bank()
  const r = rig({ governor: {
    plan: p => ({ ...bank.plan(p), softwareThreads }), capacity: () => denial,
  } }, bank)
  r.quote()
  expect(r.child.of('Grant')).toHaveLength(0)
  expect(r.child.of('DenyPlan')[0].body.detail).toMatch(/software threads/i)
  bank.check()
})

test.each([1, maxSoftwareThreads])('passes through %s software threads regardless of slot count', softwareThreads => {
  const bank = new Bank()
  const r = rig({ governor: {
    plan: p => ({ ...bank.plan(p), softwareThreads }), capacity: () => denial,
  } }, bank)
  r.quote()
  expect(r.child.of('Grant')[0].body.softwareThreads).toBe(softwareThreads)
  r.child.exit()
  bank.check()
})

test.each(['threads', 'active', 'spare', 'retention', 'adapter', 'handles', 'owner', 'null adapter', 'dimensions', 'ceiling', 'storage', 'alias', 'mode'])(
  'unusable grant %s is unwound before denial', reason => {
    const config = ['adapter', 'handles', 'owner', 'null adapter'].includes(reason) ? shared : { ...launch, maxPayloadBytes: reason === 'ceiling' ? 4n : launch.maxPayloadBytes }
    const bank = new Bank()
    const r = rig({ launch: config, governor: {
      plan(p) {
        const g = bank.plan(p, reason === 'mode' ? shared : config)
        if (reason === 'threads') g.decoderThreads = 0
        if (reason === 'active') g.maxActiveDecoders++
        if (reason === 'spare') g.allowSpare = true
        if (reason === 'retention') g.retainedCredits = [99n]
        if (g.outputs.kind === 'shared-d3d11') {
          if (reason === 'adapter') g.outputs.adapterLuid = '00000000:00000000'
          if (reason === 'handles') g.outputs.handles.fill(1n)
          if (reason === 'owner') g.outputs.ownerPid = 0
        }
        if (g.outputs.kind === 'bytes') {
          if (reason === 'storage') g.outputs.views[0] = new Uint8Array(0)
          if (reason === 'alias') g.outputs.views[1] = g.outputs.views[0]
        }
        return g
      }, capacity: () => denial,
    } }, bank)
    r.stage()
    r.child.send('Planned', { ...plan, preparationPossible: false, delivery: config.delivery,
      requireHardware: config === shared, adapterLuid: reason === 'null adapter' ? null : plan.adapterLuid,
      width: reason === 'dimensions' ? 0 : plan.width })
    const denials = r.child.of('DenyPlan')
    expect(denials).toHaveLength(1)
    if (reason === 'threads') expect(denials[0].body.detail).toMatch(/decoder threads/i)
    if (reason === 'alias') expect(denials[0].body.detail).toMatch(/overlap/i)
    if (reason === 'mode') expect(denials[0].body.detail).toMatch(/output kind/i)
    expect(r.child.of('Grant')).toHaveLength(0)
    bank.check()
  })

test('local Stage refusal leaves serving untouched', () => {
  const r = rig()
  r.serve()
  expect(r.app.stage({ ...spec, project: { text: 'x'.repeat(ceilings.maxHeaderBytes) } })).toBe(false)
  expect(r.events.at(-1)).toMatchObject({ kind: 'Unsent', error: { violation: 'limit' } })
  expect(r.app.observe(sample)).toBe(true)
  expect(r.child.of('Stage')).toHaveLength(1)
})

test('old output returns locally while the same index is held in a new generation', () => {
  const r = rig()
  r.serve()
  const { child, app } = r
  child.send('Picture', picture)
  app.stage({ ...spec, revision: next.revision })
  child.send('Planned', replacement)
  child.send('Ended', ended)
  child.send('Ready', bound)
  const publication = { ...picture.publication, outputSet: bound.outputSet, ticket: 3n }
  child.send('Picture', { ...picture, publication, scope: next })
  const [old, current] = r.pictures()
  old.release()
  expect(r.bank.counts()).toEqual([1, 1, 0, 0])
  expect(child.of('Release')).toHaveLength(0)
  current.release()
  child.send('Picture', { ...picture, publication: { ...publication, ticket: 4n }, scope: next })
  current.release()
  expect(child.of('Release').map(h => h.body.ticket)).toEqual([3n])
  r.pictures()[2].release()
  expect(child.of('Release').map(h => h.body.ticket)).toEqual([3n, 4n])
  child.exit()
  r.bank.check()
})

test('a short capacity batch is rolled back and denied as a whole', () => {
  const bank = new Bank()
  const r = rig({ governor: { plan: p => bank.plan(p), capacity: q => [bank.loan('credit', q.scope)] } }, bank)
  r.serve()
  r.child.send('Capacity', capacity)
  expect(r.child.of('CapacityAnswer')).toMatchObject([
    { body: { decision: { denied: { reason: 'resource', detail: expect.stringMatching(/lease count/i) } } } },
  ])
  expect(bank.counts()).toEqual([0, 0, 1])
  r.child.exit()
  bank.check()
})

test('a grant refused by the wire unwinds even if no exit follows', () => {
  const bank = new Bank()
  const r = rig({ launch: { ...launch, maxHeaderBytes: 2048n },
    governor: { plan: p => bank.plan(p, launch, 512), capacity: () => denial } }, bank)
  r.quote()
  expect(r.failures()).toMatchObject([{ kind: 'send', error: { violation: 'limit' } }])
  expect(r.child.of('Grant')).toHaveLength(0)
  bank.check()
})

test('a queued grant remains charged on overflow until process loss', () => {
  const r = rig({ queue: { records: 0, bytes: 0n } })
  r.hello()
  const write = r.child.stdin.write.bind(r.child.stdin)
  vi.spyOn(r.child.stdin, 'write').mockImplementationOnce((data: Buffer) => { write(data); return false })
  r.app.stage(spec)
  r.child.send('Planned', plan)
  expect(r.failures()).toMatchObject([{ kind: 'queue' }])
  expect(r.bank.counts()).toEqual([0, 0])
  r.child.exit()
  r.bank.check()
})

test('shared inspection grants no handles even without a viewer adapter', () => {
  const r = rig({ launch: { ...shared, mode: 'inspection' } })
  r.stage()
  r.child.send('Planned', { ...plan, delivery: shared.delivery, requireHardware: true, adapterLuid: null })
  expect(r.child.of('Grant')[0]?.body.outputs).toMatchObject({ kind: 'inspection', count: 1 })
  r.child.exit()
  r.bank.check()
})

test('a plan denial keeps its local detail through Refused, Ended and the archive', () => {
  const bank = new Bank()
  const r = rig({ governor: {
    plan: p => ({ ...bank.plan(p), allowSpare: true }), capacity: () => denial,
  } }, bank)
  r.stage()
  r.child.send('Planned', { ...plan, preparationPossible: false })
  const { reason, detail } = r.child.of('DenyPlan')[0].body
  expect(detail).toMatch(/spare/i)
  const rejection = { admissionDenied: reason }
  r.child.send('Refused', { ...refused, reason: rejection })
  expect(r.events.at(-1)).toMatchObject({ kind: 'Refused', planDenial: { reason, detail } })
  r.child.send('Ended', { ...ended, reason: rejection })
  expect(r.events.at(-1)).toMatchObject({ kind: 'Ended', planDenial: { reason, detail } })
  r.child.exit()
  expect(r.archive().attempts[0].planDenial).toEqual({ reason, detail })
  bank.check()
})

test('shutdown refuses observations while the scope is still serving', () => {
  const r = rig()
  r.serve()
  expect(r.app.shutdown('done')).toBe(true)
  expect(r.app.observe(sample)).toBe(false)
  expect(r.child.of('Observe')).toEqual([])
})

test('final counters replace progress in the archive', () => {
  const r = rig()
  r.serve()
  r.child.send('Progress', progress)
  r.child.send('Ended', ended)
  r.child.exit()
  const [attempt] = r.archive().attempts
  expect(attempt.finalCounters).toEqual(ended.finalCounters)
  expect(attempt).not.toHaveProperty('progress')
})

test('Ended cannot transfer an offered credit without governor approval', () => {
  const bank = new Bank()
  const r = rig({ governor: {
    plan: p => ({ ...bank.plan(p), retainedCredits: [] }), capacity: q => bank.capacity(q),
  } }, bank)
  r.serve()
  r.child.send('Capacity', { ...capacity, slots: [plan.slots[0]] })
  r.app.stage({ ...spec, revision: next.revision })
  r.child.send('Planned', { ...replacement, retained: [{ credit: 1n, slot: 0, owner: 1n }] })
  expect(r.child.of('Grant')[1].body.retainedCredits).toEqual([])
  expect(r.failures()).toEqual([])
  r.child.send('Ended', ended)
  expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'credits' } }])
  expect(r.child.of('ProtocolError')).toMatchObject([{ body: { kind: 'credits' } }])
  expect(bank.loans.every(l => l.calls === 0)).toBe(true)
  r.child.exit(4)
  bank.check()
})
