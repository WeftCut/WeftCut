import { expect, test } from 'vitest'
import type { Violation } from '../wire'
import {
  bound, bye, capacity, ended, inspection, invalid, launch, next, park, picture, plan, progress,
  ready, refused, replacement, retired, rig, sample, scope, spec, voidPlan, withdrawal, type Rig,
} from './testing/scripted'

type Break = (r: Rig) => void
const zero = { ...scope, session: 0n }
const publication = picture.publication
const rules: [string, Violation, keyof Pick<Rig, 'hello' | 'stage' | 'quote' | 'serve'>, Break][] = [
  ['unsolicited quote', 'graph', 'hello', r => r.child.send('Planned', plan)],
  ['stage command', 'graph', 'stage', r => r.child.send('Planned', { ...plan, command: 2n })],
  ['stage view', 'graph', 'stage', r => r.child.send('Planned', { ...plan, scope: { ...scope, view: 1n } })],
  ['stage revision', 'graph', 'stage', r => r.child.send('Planned', { ...plan, scope: next })],
  ['stage output', 'graph', 'stage', r => r.child.send('Planned', { ...plan, output: 'working' })],
  ['hardware', 'graph', 'stage', r => r.child.send('Planned', { ...plan, requireHardware: true })],
  ['delivery', 'delivery', 'stage', r => r.child.send('Planned', { ...plan, delivery: 'shared-d3d11' })],
  ['positive plan', 'graph', 'stage', r => r.child.send('Planned', { ...plan, plan: 0n })],
  ['positive session', 'graph', 'stage', r => r.child.send('Planned', { ...plan, scope: zero })],
  ['session reuse', 'graph', 'serve', r => {
    r.app.stage(spec)
    r.child.send('Invalid', { ...invalid, command: 2n })
  }],
  ['second quote', 'graph', 'quote', r => r.child.send('Planned', { ...plan, request: 2n })],
  ['rejection scope', 'graph', 'quote', r => r.child.send('Invalid', { ...invalid, scope: zero })],
  ['repeated rejection', 'graph', 'quote', r => { r.child.send('Invalid', invalid); r.child.send('Refused', refused) }],
  ['rejection after fault', 'graph', 'quote', r => {
    r.app.fault({ scope, kind: 'host', origin: 'main', message: 'lost' })
    r.child.send('Refused', refused)
    r.child.send('Ready', ready)
  }],
  ['rejected ready', 'graph', 'quote', r => { r.child.send('Refused', refused); r.child.send('Ready', ready) }],
  ['zero end', 'graph', 'stage', r => r.child.send('Ended', { ...ended, scope: zero })],
  ['end command', 'graph', 'serve', r => r.child.send('Ended', { ...ended, command: 2n })],
  ['second end', 'graph', 'serve', r => { r.child.send('Ended', ended); r.child.send('Ended', ended) }],
  ['source failure scope', 'graph', 'serve', r => r.child.send('SourceFailed', { scope: next, source: {
    path: 'clip', version: null, decodePath: { lane: 'd3d11va' }, phase: 'open', kind: 'decode', message: 'failed',
  } })],
  ['progress scope', 'graph', 'serve', r => r.child.send('Progress', { ...progress, scope: next })],
  ['request zero', 'answer', 'stage', r => r.child.send('Planned', { ...plan, request: 0n })],
  ['request reuse', 'answer', 'serve', r => r.child.send('Capacity', { ...capacity, request: plan.request })],
  ['capacity before ready', 'answer', 'quote', r => r.child.send('Capacity', capacity)],
  ['capacity scope', 'answer', 'serve', r => r.child.send('Capacity', { ...capacity, scope: next })],
  ['capacity plan', 'answer', 'serve', r => r.child.send('Capacity', { ...capacity, plan: 1n })],
  ['empty slots', 'answer', 'serve', r => r.child.send('Capacity', { ...capacity, slots: [] })],
  ['duplicate slots', 'answer', 'serve', r => r.child.send('Capacity', { ...capacity, slots: Array(2).fill(plan.slots[0]) })],
  ['altered source kind', 'answer', 'serve', r => r.child.send('Capacity', {
    ...capacity, slots: [{ ...plan.slots[0], sourceKind: 'd3d11' }],
  })],
  ['altered slot', 'answer', 'serve', r => r.child.send('Capacity', { ...capacity, slots: [{ ...plan.slots[0], inputBytes: 0n }] })],
  ['multiple spare', 'answer', 'serve', r => r.child.send('Capacity', { ...capacity, spare: true })],
  ['unauthorized spare', 'answer', 'stage', r => {
    r.child.send('Planned', { ...plan, preparationPossible: false })
    r.child.send('Ready', ready)
    r.child.send('Capacity', { ...capacity, spare: true, slots: [plan.slots[0]] })
  }],
  ['unseen lane', 'answer', 'serve', r => {
    const seen = r.child.sent
    r.child.send('Capacity', capacity)
    r.child.send('Capacity', { ...capacity, request: 3n }, seen)
  }],
  ['withdraw address', 'answer', 'quote', r => r.child.send('Withdrawn', { ...voidPlan, scope: next })],
  ['withdraw kind', 'answer', 'quote', r => r.child.send('Withdrawn', { ...voidPlan, kind: 'capacity' })],
  ['withdraw twice', 'answer', 'quote', r => { r.child.send('Withdrawn', voidPlan); r.child.send('Withdrawn', voidPlan) }],
  ['settled plan', 'answer', 'serve', r => r.child.send('Withdrawn', voidPlan)],
  ['settled lane', 'answer', 'serve', r => {
    r.child.send('Capacity', capacity)
    r.child.send('Capacity', { ...capacity, request: 3n })
    r.child.send('Withdrawn', withdrawal)
  }],
  ['unknown credit', 'credits', 'serve', r => r.child.send('Retired', retired)],
  ['wrong holder', 'credits', 'serve', r => {
    r.child.send('Capacity', capacity)
    r.child.send('Retired', { ...retired, scope: next })
  }],
  ['acknowledged retirement', 'credits', 'serve', r => {
    r.child.send('Capacity', capacity)
    r.child.send('Retired', retired)
    r.app.observe(sample)
    r.child.send('Retired', retired)
  }],
  ['fixed owner', 'credits', 'serve', r => r.child.send('Retired', { scope: next, credits: [], fixedReservations: [1n] })],
  ['held at end', 'credits', 'serve', r => { r.child.send('Capacity', capacity); r.child.send('Ended', ended) }],
  ['ready without grant', 'binding', 'stage', r => r.child.send('Ready', ready)],
  ['ready after withdrawal', 'binding', 'quote', r => { r.child.send('Withdrawn', voidPlan); r.child.send('Ready', ready) }],
  ['ready command', 'graph', 'quote', r => r.child.send('Ready', { ...ready, command: 2n })],
  ['ready scope', 'graph', 'quote', r => r.child.send('Ready', { ...ready, scope: { ...scope, session: 2n } })],
  ['ready plan', 'binding', 'quote', r => r.child.send('Ready', { ...ready, plan: 1n })],
  ['ready count', 'binding', 'quote', r => r.child.send('Ready', { ...ready, outputCount: 1 })],
  ['ready threads', 'binding', 'quote', r => r.child.send('Ready', { ...ready, decoderThreads: 1 })],
  ['ready delivery', 'delivery', 'quote', r => r.child.send('Ready', { ...ready, delivery: 'shared-d3d11' })],
  ['ready generation', 'binding', 'serve', r => {
    r.app.stage({ ...spec, revision: next.revision })
    r.child.send('Planned', replacement)
    r.child.send('Ended', ended)
    r.child.send('Ready', { ...bound, outputSet: ready.outputSet })
  }],
  ['replacement order', 'binding', 'serve', r => {
    r.app.stage({ ...spec, revision: next.revision })
    r.child.send('Planned', replacement)
    r.child.send('Ready', bound)
  }],
  ['picture before ready', 'binding', 'quote', r => r.child.send('Picture', picture)],
  ['picture scope', 'binding', 'serve', r => r.child.send('Picture', { ...picture, scope: next })],
  ['actual set', 'binding', 'serve', r => r.child.send('Picture', { ...picture, publication: { ...publication, outputSet: 1n } })],
  ['output index', 'binding', 'serve', r => r.child.send('Picture', { ...picture, publication: { ...publication, output: ready.outputCount } })],
  ['ticket zero', 'binding', 'serve', r => r.child.send('Picture', { ...picture, publication: { ...publication, ticket: 0n } })],
  ['ticket reuse', 'binding', 'serve', r => {
    r.child.send('Picture', picture)
    r.child.send('Picture', { ...picture, publication: { ...publication, output: 1 } })
  }],
  ['occupied output', 'binding', 'serve', r => {
    r.child.send('Picture', picture)
    r.child.send('Picture', { ...picture, publication: { ...publication, ticket: 3n } }, r.child.sent, Buffer.alloc(8, 2))
  }],
  ['payload size', 'payload', 'serve', r => r.child.send('Picture', picture, r.child.sent, Buffer.alloc(4, 1))],
  ['picture delivery', 'delivery', 'serve', r => r.child.send('Picture', { ...picture, delivery: 'shared-d3d11' })],
  ['publication mode', 'mode', 'serve', r => r.child.send('Inspection', inspection)],
  ['inspection index', 'binding', 'serve', r => r.child.send('Inspection', { ...inspection, publication: { ...publication, output: 1 } })],
  ['early receipt', 'graph', 'serve', r => { r.app.park(); r.child.send('Parked', park) }],
  ['receipt scope', 'graph', 'serve', r => { r.app.park(); r.child.send('Ended', ended); r.child.send('Parked', { ...park, scope: next }) }],
  ['receipt set', 'graph', 'serve', r => { r.app.park(); r.child.send('Ended', ended); r.child.send('Parked', { ...park, retiredOutputSet: null }) }],
  ['receipt twice', 'graph', 'serve', r => {
    r.app.park()
    r.child.send('Ended', ended)
    r.child.send('Parked', park)
    r.child.send('Parked', park)
  }],
  ['receipt batch', 'graph', 'serve', r => {
    r.app.stage({ ...spec, revision: next.revision })
    r.app.park()
    r.child.send('Ended', ended)
    r.child.send('Planned', replacement)
  }],
  ['crossing receipt unseen', 'graph', 'serve', r => {
    const seen = r.child.sent
    r.app.park()
    r.child.send('Ended', ended, seen)
    r.child.send('Parked', park, seen)
  }],
  ['bye candidate', 'graph', 'stage', r => { r.app.shutdown('done'); r.child.send('Bye', bye) }],
  ['bye active', 'graph', 'serve', r => { r.app.shutdown('done'); r.child.send('Bye', bye) }],
  ['bye receipt', 'graph', 'serve', r => {
    r.app.park()
    r.child.send('Ended', ended, r.child.sent - 1n)
    r.app.shutdown('done')
    r.child.send('Bye', bye)
  }],
  ['bye echo', 'graph', 'hello', r => { r.app.shutdown('done'); r.child.send('Bye', { ...bye, reason: 'other' }) }],
]

test.each(rules)('worker violation %s', (name, violation, start, breakRule) => {
  const r = rig({ launch: { ...launch, mode: name === 'inspection index' ? 'inspection' : 'viewer' } })
  r[start]()
  expect(r.failures()).toEqual([])
  let loans = 0
  if (name === 'payload size') {
    const view = r.bank.views[0]
    Object.defineProperty(view, 'byteLength', { get() { loans++; return view.length } })
  }
  breakRule(r)
  expect(loans).toBe(0)
  expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation } }])
  expect(r.child.of('ProtocolError')).toMatchObject([{ body: { kind: violation } }])
  expect(r.child.signals).toEqual(['SIGTERM'])
  r.unusable()
  const delivered = ['occupied output', 'ticket reuse'].includes(name) ? 1 : 0
  r.child.send('Picture', picture)
  expect(r.pictures()).toHaveLength(delivered)
  for (const view of r.bank.views) expect(view.every(x => x === (delivered && view === r.bank.views[0] ? 9 : 0))).toBe(true)
  for (const p of r.pictures()) p.release()
  r.child.exit(4)
  expect(r.archive().diagnosis).toEqual(r.failures()[0])
  r.bank.check()
})
