import { expect, test, vi } from 'vitest'
import {
  bye, capacity, deadlines, ended, launch, next, park, picture, plan, ready, replacement, retired, rig, spec, voidPlan, withdrawal,
} from '../worker/testing/scripted'
import { setup } from './testing/budgets'

const inspection = { ...launch, mode: 'inspection' as const }

test.each([0, 2, 3, 4, 5, 6, 101, 'signal', 'io', 'protocol', 'deadline'])(
  'both lanes stay charged through failure and settle at exit %s', end => {
    const { governor, snapshot } = setup()
    const before = snapshot()
    const r = rig({ governor, launch: inspection })
    const { child, app, clock } = r
    r.serve()
    expect(child.of('DenyPlan')).toEqual([])
    const ready = snapshot()
    child.send('Capacity', capacity)
    const foreground = snapshot()
    child.send('Capacity', { ...capacity, request: 3n, spare: true, slots: capacity.slots.slice(1) })
    expect(r.failures()).toEqual([])
    const live = snapshot()
    expect(live.preview).toEqual(before.preview)
    expect(foreground.buffers.preview_bytes).toBeGreaterThan(ready.buffers.preview_bytes)
    expect(live.buffers.preview_bytes).toBeGreaterThan(foreground.buffers.preview_bytes)
    expect(live.held).toBeGreaterThan(foreground.held)
    if (end === 'io') child.stdout.emit('error', Error('pipe'))
    else if (end === 'protocol') child.stdout.write(Buffer.alloc(24))
    else if (end === 'deadline') {
      app.shutdown('lost')
      clock.tick(deadlines.shutdown)
      clock.tick(deadlines.exit)
    } else child.stdout.emit('end')
    expect(snapshot()).toEqual(live)
    if (typeof end === 'number') child.exit(end)
    else child.exit(null, 'SIGKILL')
    expect(r.archive().diagnosis?.kind).toBe(typeof end === 'number' || end === 'signal' ? 'boundary' : end)
    expect(snapshot()).toEqual(before)
  })

test('withdrawal, retirement and clean park each settle their own reservations', () => {
  const { governor, snapshot } = setup()
  const before = snapshot()
  const r = rig({ governor, launch: inspection })
  const { child, app } = r
  r.quote()
  expect(child.of('Grant')[0]?.body.outputs).toMatchObject({ kind: 'inspection', count: 1 })
  child.send('Withdrawn', voidPlan)
  expect(snapshot()).toEqual(before)
  child.send('Ended', ended)
  app.stage({ ...spec, revision: next.revision })
  child.send('Planned', replacement)
  child.send('Ready', { ...ready, scope: next, command: 2n, outputCount: 1 })
  const fixed = snapshot()
  expect(fixed.buffers.preview_bytes).toBe(Number(plan.sceneBytes + plan.targetBytes + plan.outputBytes))
  const question = { ...capacity, scope: next, request: 4n }
  child.send('Capacity', question)
  child.send('Withdrawn', { ...withdrawal, scope: next, request: question.request })
  expect(snapshot()).toEqual(fixed)
  child.send('Capacity', { ...question, request: 5n })
  app.park()
  child.send('Retired', { ...retired, scope: next, credits: [3n, 4n], fixedReservations: [child.of('Grant')[1].body.fixedReservation] })
  expect(snapshot()).toEqual(fixed)
  child.send('Ended', { ...ended, scope: next, command: 2n })
  expect(snapshot()).toEqual(before)
  child.send('Parked', { ...park, scope: next })
  app.shutdown('done')
  child.send('Bye', { ...bye, lastSession: next.session })
  child.exit()
  expect(r.archive().diagnosis).toBeUndefined()
  expect(snapshot()).toEqual(before)
})

test('a reader keeps the entire output set charged past Settled until its last return', () => {
  const release = vi.fn()
  const { governor, policy, snapshot } = setup({ outputs: {
    kind: 'bytes',
    acquire: (p, count) => ({
      kind: 'bytes', views: Array.from({ length: count }, () => new Uint8Array(Number(p.outputBytes))), lease: { release },
    }),
  } })
  policy.outputCount = ready.outputCount
  const before = snapshot()
  const r = rig({ governor })
  r.serve()
  r.child.send('Picture', picture)
  r.child.exit(5)
  expect(r.archive().retained).toEqual([{ scope: picture.scope, publication: picture.publication }])
  expect(snapshot()).toMatchObject({ buffers: { preview_bytes: policy.outputCount * Number(plan.outputBytes) }, held: 2 })
  expect(release).not.toHaveBeenCalled()
  const reader = r.pictures()[0]
  reader.release()
  reader.release()
  expect(release).toHaveBeenCalledTimes(1)
  expect(snapshot()).toEqual(before)
})
