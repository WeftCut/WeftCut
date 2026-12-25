import { expect, test, vi } from 'vitest'
import { setup } from '../governor/testing/budgets'
import { decode, Link, WireError } from '../wire'
import { maxSupplyBytes } from '../wire/codec'
import { PictureRefusal, type Host } from './contract'
import { capacity, ceilings, deadlines, ended, launch, next, plan, ready, replacement, rig, sample, scope, spec } from './testing/scripted'

const tile = { key: 9n, width: 2, height: 1 }
const pixels = Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 128)
const other = { ...tile, key: 10n }
const frame = { x: -2.5, y: 0.25, width: 10, height: 4 }
const scene = { ...spec, pictures: { heading: tile, cue: { ...tile, frame }, empty: null, other } }
const q = { scope, request: 2n, ...tile }
const receipt = { request: q.request }
const withdrawal = { ...receipt, scope, kind: 'picture' } as const

function deferred() {
  let answer!: (bytes: Uint8Array) => void
  const result = new Promise<Uint8Array>(resolve => { answer = resolve })
  return { answer, result }
}

function serve(pullPicture?: Host['pullPicture'], options: Partial<Host> = {}) {
  const r = rig({ pullPicture, ...options })
  r.hello()
  r.app.stage(scene)
  r.child.send('Planned', plan)
  r.child.send('Ready', ready)
  return r
}

test('one Stage and one callback before any pixel is requested, even with no store', async () => {
  const { answer, result } = deferred()
  const pullPicture = vi.fn(() => result)
  const { child, app, hello, failures } = rig({ pullPicture })
  const writes: Buffer[] = []
  child.stdin.on('data', (bytes: Buffer) => writes.push(bytes))
  const sent = vi.fn()
  app.stage(scene, sent)
  hello()
  expect(child.writes.map(m => m.kind)).toEqual(['Hello', 'Stage'])
  expect(child.of('Stage')[0].body.pictures).toEqual([
    { layerId: 'heading', picture: { ...tile, frame: null } }, { layerId: 'cue', picture: { ...tile, frame } },
    { layerId: 'empty', picture: null }, { layerId: 'other', picture: { ...other, frame: null } },
  ])
  child.send('Planned', plan)
  child.send('Ready', ready)
  expect(pullPicture).not.toHaveBeenCalled()
  child.send('PictureRequest', { ...q, ...other })
  expect(pullPicture).toHaveBeenCalledExactlyOnceWith(other, expect.any(AbortSignal))
  expect(child.of('PictureAnswer')).toEqual([])
  answer(pixels)
  await result
  expect(decode('main', writes.at(-1)!, ceilings).payload).toEqual(Buffer.from(pixels))
  expect(child.of('PictureAnswer')[0].body).toEqual({ request: q.request, width: 2, height: 1, reason: null })
  child.send('PictureReceived', receipt)
  expect(sent).toHaveBeenCalledExactlyOnceWith(1n)
  expect(child.of('Stage')).toHaveLength(1)
  expect(failures()).toEqual([])
})

test.each([
  ['null', 'unavailable'], ['absent', 'noProvider'], ['throw', 'error'], ['reject', 'error'],
  ['short', 'length'], ['long', 'length'], ['page', 'TextTimeout'], ['timeout', 'timeout'],
])('a candidate pull failing by %s refuses only that attempt', async (cause, reason) => {
  const { answer, result } = deferred()
  const provider = vi.fn((_input: typeof tile, _signal: AbortSignal) => {
    if (cause === 'throw') throw Error('offline')
    if (cause === 'reject') return Promise.reject(Error('gone'))
    if (cause === 'page') return Promise.reject(new PictureRefusal('TextTimeout'))
    if (cause === 'null') return null
    if (cause === 'timeout') return result
    return new Uint8Array(pixels.length + (cause === 'short' ? -1 : 1))
  })
  const r = serve(cause === 'absent' ? undefined : provider)
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Planned', replacement)
  const request = replacement.request + 1n
  r.child.send('PictureRequest', { ...q, scope: next, request })
  if (cause === 'timeout') {
    r.clock.tick(deadlines.graph - 1n)
    expect(r.child.of('PictureAnswer')).toEqual([])
    r.clock.tick(1n)
    expect(provider.mock.calls[0][1].aborted).toBe(true)
    answer(pixels)
  }
  await Promise.resolve()
  expect(r.child.of('PictureAnswer').map(h => h.body)).toEqual([{ request, width: 2, height: 1, reason }])
  r.child.send('PictureReceived', { request })
  const body = { ...ended, command: 2n, scope: next, reason: { refused: { picture: { key: tile.key, reason } } } }
  r.child.send('Ended', body)
  expect(r.events.at(-1)).toMatchObject({ kind: 'Ended', body })
  expect(r.clock.pending.size).toBe(0)
  expect(r.app.observe(sample)).toBe(true)
  expect(r.child.of('Observe')[0].body.scope).toEqual(scope)
  expect(r.failures()).toEqual([])
})

test('old and new questions coexist across stage, grant, refusal and a pending replacement', async () => {
  const old = deferred()
  const provider = vi.fn((_input: typeof tile, _signal: AbortSignal) => old.result)
  const r = serve(provider)
  const { child, app } = r
  child.send('PictureRequest', q)
  app.stage({ ...scene, revision: next.revision })
  child.send('Planned', replacement)
  child.send('PictureRequest', { ...q, ...other, scope: next, request: 4n })
  app.stage({ ...scene, revision: 13n })
  child.send('Withdrawn', { ...withdrawal, scope: next, request: 4n })
  expect(provider.mock.calls[1][1].aborted).toBe(true)
  child.send('Refused', { scope: next, command: 2n, previousSceneUsable: true, reason: { refused: 'adapter' } })
  child.send('PictureRequest', { ...q, ...other, request: 5n })
  child.send('Ended', { ...ended, scope: next, command: 2n })
  expect(provider.mock.calls[0][1].aborted).toBe(false)
  child.send('Parked', { command: 1n, scope: next, retiredOutputSet: null })
  old.answer(pixels)
  await old.result
  child.send('PictureReceived', receipt)
  expect(child.of('PictureAnswer').map(a => a.body.request)).toEqual([2n, 5n])
  child.send('PictureReceived', { request: 5n })
  expect(child.of('Stage').map(a => a.body.revision)).toEqual([11n, 12n, 13n])
  expect(r.failures()).toEqual([])
})

test('a shared pull changes owner without restarting when the old scene leaves', async () => {
  const d = deferred()
  const pull = vi.fn(() => d.result)
  const r = serve(pull)
  r.child.send('PictureRequest', q)
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Planned', replacement)
  r.child.send('PictureOwner', { ...receipt, scope: next })
  r.child.send('Ended', ended)
  d.answer(pixels)
  await d.result
  expect(pull).toHaveBeenCalledOnce()
  expect(r.child.of('PictureAnswer')).toHaveLength(1)
  r.child.send('Withdrawn', { ...withdrawal, scope: next })
  r.child.send('PictureReceived', receipt)
  expect(r.failures()).toEqual([])
})

test.each(['withdraw', 'exit', 'close', 'failure', 'illegal end'])('late answers after %s are abandoned', async action => {
  const { answer, result } = deferred()
  const pull = vi.fn((_input: typeof tile, _signal: AbortSignal) => result)
  const r = serve(pull)
  r.child.send('PictureRequest', q)
  if (action === 'withdraw') {
    r.app.park()
    r.child.send('Withdrawn', withdrawal)
  }
  if (action === 'exit') r.child.emit('exit', 1, null)
  if (action === 'close') r.child.emit('close', 1, null)
  if (action === 'failure') r.child.stdout.emit('error', Error('lost'))
  if (action === 'illegal end') {
    r.child.send('Ended', ended)
    expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'answer' } }])
  }
  expect(pull.mock.calls[0][1].aborted).toBe(true)
  answer(pixels)
  await result
  expect(r.child.of('PictureAnswer')).toHaveLength(0)
  expect(r.events.some(e => e.kind === 'Unsent')).toBe(false)
})

test('a later pull can upload first and its receipt can cross the end of the scene', async () => {
  const slow = deferred()
  const r = serve(input => input.key === tile.key ? slow.result : pixels, { sampleOnBackpressure: true })
  r.child.send('PictureRequest', q)
  r.child.send('PictureRequest', { ...q, ...other, request: 3n })
  expect(r.child.of('PictureAnswer').map(a => a.body.request)).toEqual([3n])
  expect(r.app.observe(sample)).toBe(true)
  r.child.send('Withdrawn', { ...withdrawal, request: 3n })
  r.child.send('Withdrawn', withdrawal)
  r.child.send('Ended', ended)
  r.child.send('PictureReceived', { request: 3n })
  slow.answer(pixels)
  await slow.result
  expect(r.child.of('PictureAnswer')).toHaveLength(1)
  expect(r.clock.pending.size).toBe(0)
  expect(r.failures()).toEqual([])
})

test('a withdrawn opening pull cannot restart the stage deadline after rejection', () => {
  const r = serve(() => deferred().result)
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Planned', replacement)
  r.child.send('PictureRequest', { ...q, request: 4n, scope: next })
  r.child.send('Refused', { scope: next, command: 2n, previousSceneUsable: true, reason: { refused: 'adapter' } })
  r.child.send('Withdrawn', { ...withdrawal, request: 4n, scope: next })
  expect(r.clock.pending.size).toBe(0)
  r.child.send('Ended', { ...ended, scope: next, command: 2n })
  expect(r.failures()).toEqual([])
})

test('one payload at a time leaves observation, stage, denial, capacity and park free', () => {
  const r = serve(vi.fn().mockReturnValueOnce(pixels).mockReturnValueOnce(pixels).mockReturnValueOnce(null))
  const { child, app } = r
  child.send('PictureRequest', q)
  child.send('PictureRequest', { ...q, ...other, request: 3n })
  app.observe(sample)
  app.stage({ ...scene, revision: next.revision })
  child.send('Planned', { ...replacement, request: 4n })
  child.send('PictureRequest', { ...q, scope: next, request: 5n })
  child.send('PictureReceived', { request: 5n })
  child.send('Capacity', { ...capacity, request: 6n })
  app.park()
  expect(child.writes.slice(3).map(h => h.kind)).toEqual([
    'PictureAnswer', 'Observe', 'Stage', 'Grant', 'PictureAnswer', 'CapacityAnswer', 'Park', 'Park',
  ])
  expect(child.of('PictureAnswer')[1].body.reason).toBe('unavailable')
  child.send('Withdrawn', withdrawal)
  expect(child.of('PictureAnswer')).toHaveLength(2)
  child.send('PictureReceived', receipt)
  expect(child.of('PictureAnswer').at(-1)?.body.request).toBe(3n)
  expect(r.failures()).toEqual([])
})

test.each(['unknown', 'width', 'height', 'session', 'repeated', 'before grant', 'unseen grant', 'ended',
  'unsolicited receipt', 'unseen receipt', 'wrong withdrawal', 'twice', 'owner', 'transfer key'])('illegal picture order or address %s', why => {
  const r = serve(() => pixels)
  const { child, app } = r
  if (why === 'ended') child.send('Ended', ended)
  if (why === 'before grant') app.stage({ ...scene, revision: next.revision })
  if (why === 'unsolicited receipt') child.send('PictureReceived', receipt)
  else if (why === 'unseen grant') {
    app.stage({ ...scene, revision: next.revision })
    child.send('Planned', replacement)
    child.send('PictureRequest', { ...q, request: 4n, scope: next }, child.sent - 1n)
  } else {
    child.send('PictureRequest', { ...q,
      scope: ['session', 'before grant'].includes(why) ? next : scope, key: why === 'unknown' ? 0n : q.key,
      width: why === 'width' ? 3 : q.width, height: why === 'height' ? 2 : q.height })
    if (why === 'repeated') child.send('PictureRequest', q)
    if (why === 'unseen receipt') child.send('PictureReceived', receipt, child.sent - 1n)
    if (why === 'wrong withdrawal') child.send('Withdrawn', { ...withdrawal, scope: next })
    if (why === 'twice') {
      child.send('Withdrawn', withdrawal)
      child.send('Withdrawn', withdrawal)
    }
    if (why === 'owner') child.send('PictureOwner', { scope, ...receipt })
    if (why === 'transfer key') {
      app.stage({ ...spec, revision: next.revision })
      child.send('Planned', replacement)
      child.send('PictureOwner', { scope: next, ...receipt })
    }
  }
  expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'answer' } }])
})

test('a serving pull cannot postpone the deadline for an unrelated opening', () => {
  const r = serve(() => pixels)
  r.app.stage({ ...spec, revision: next.revision })
  r.child.send('Planned', replacement)
  r.clock.tick(deadlines.graph - 1n)
  r.child.send('PictureRequest', { ...q, request: 4n })
  r.child.send('PictureReceived', { request: 4n })
  expect(r.clock.pending.size).toBe(1)
  r.clock.tick(1n)
  expect(r.failures()).toMatchObject([{ kind: 'deadline', operation: 'stage' }])
})

test('a candidate has to finish opening after its last receipt', () => {
  const r = rig({ pullPicture: () => pixels })
  r.hello()
  r.app.stage(scene)
  r.child.send('Planned', plan)
  r.child.send('PictureRequest', q)
  r.child.send('PictureReceived', receipt)
  r.clock.tick(deadlines.graph)
  expect(r.failures()).toMatchObject([{ kind: 'deadline', operation: 'stage' }])
})

test('Ready must acknowledge the grant before a serving request', () => {
  const r = rig()
  r.quote()
  r.child.send('Ready', ready, r.child.sent - 1n)
  expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'answer' } }])
})

test('draining stdout after exit accepts final receipts and withdrawals without starting new work', () => {
  const pull = vi.fn(() => pixels)
  const r = serve(pull)
  r.child.send('PictureRequest', q)
  r.child.send('PictureRequest', { ...q, ...other, request: 3n })
  r.child.emit('exit', 0, null)
  r.child.send('PictureReceived', receipt)
  r.child.send('Withdrawn', { ...withdrawal, request: 3n })
  r.child.send('PictureRequest', { ...q, request: 4n })
  r.child.send('Withdrawn', { ...withdrawal, request: 4n })
  r.child.send('Ended', ended)
  expect(pull).toHaveBeenCalledTimes(2)
  expect(r.clock.pending.size).toBe(0)
  expect(r.failures()).toEqual([])
})

test('a queued raster withdrawn before its turn does not upload', () => {
  const r = serve(() => pixels)
  r.child.send('PictureRequest', q)
  r.child.send('PictureRequest', { ...q, ...other, request: 3n })
  r.child.send('Withdrawn', { ...withdrawal, request: 3n })
  r.child.send('PictureReceived', receipt)
  expect(r.child.of('PictureAnswer')).toHaveLength(1)
  expect(r.failures()).toEqual([])
})

test('a provider rejection after withdrawal cannot answer the cancelled pull', async () => {
  let reject!: () => void
  const pending = new Promise<Uint8Array>((_, fail) => { reject = fail })
  const r = serve(() => pending)
  r.child.send('PictureRequest', q)
  r.child.send('Withdrawn', withdrawal)
  reject()
  await Promise.resolve()
  expect(r.child.of('PictureAnswer')).toHaveLength(0)
  expect(r.failures()).toEqual([])
})

test.each(['end', 'withdrawal', 'receipt', 'move', 'rejected candidate'])('picture settlement rejects an invalid %s', why => {
  const r = serve(() => pixels)
  const { child, app } = r
  child.send('PictureRequest', q)
  if (why === 'end') child.send('Ended', ended)
  else {
    child.send('PictureReceived', receipt)
    if (why === 'withdrawal') child.send('Withdrawn', withdrawal)
    if (why === 'receipt') child.send('PictureReceived', receipt)
    if (why === 'move' || why === 'rejected candidate') {
      app.stage({ ...scene, revision: next.revision })
      child.send('Planned', replacement)
      if (why === 'move') child.send('PictureOwner', { ...receipt, scope: next })
      else {
        child.send('Refused', { scope: next, command: 2n, previousSceneUsable: true, reason: { refused: 'adapter' } })
        child.send('PictureRequest', { ...q, scope: next, request: 4n })
      }
    }
  }
  expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'answer' } }])
})

test('the per-picture ceiling still refuses before pulling and receipts have a deadline', () => {
  const pull = vi.fn()
  const r = rig({ pullPicture: pull })
  const width = Number(maxSupplyBytes / 4n) + 1
  r.hello()
  r.app.stage({ ...spec, pictures: { tile: { ...tile, width } } })
  r.child.send('Planned', plan)
  r.child.send('Ready', ready)
  r.child.send('PictureRequest', { ...q, width })
  expect(pull).not.toHaveBeenCalled()
  expect(r.child.of('PictureAnswer')[0].body.reason).toBe('bytes')
  r.clock.tick(deadlines.graph)
  expect(r.failures()).toMatchObject([{ kind: 'deadline', operation: 'picture' }])
})

test('a blocked upload has a separate allowance from the control queue', () => {
  const r = serve(() => new Uint8Array(4096), { queue: { records: 1, bytes: 512n } })
  const { app, child } = r
  app.stage({ ...spec, revision: next.revision, pictures: { a: { key: 1n, width: 32, height: 32 } } })
  child.send('Planned', replacement)
  const write = child.stdin.write.bind(child.stdin)
  vi.spyOn(child.stdin, 'write').mockImplementationOnce((data: Buffer) => { write(data); return false })
  expect(app.observe(sample)).toBe(true)
  child.send('PictureRequest', { scope: next, request: 4n, key: 1n, width: 32, height: 32 })
  expect(child.of('PictureAnswer')).toHaveLength(0)
  expect(app.observe({ ...sample, sequence: 2n })).toBe(true)
  child.stdin.emit('drain')
  expect(child.writes.slice(-2).map(h => h.kind)).toEqual(['PictureAnswer', 'Observe'])
  expect(r.failures()).toEqual([])
})

test('the governor receives the first quote and releases its exact charge', () => {
  const { governor, snapshot } = setup()
  const before = snapshot()
  const r = rig({ governor, launch: { ...launch, mode: 'inspection', maxPayloadBytes: 0n } })
  r.hello()
  r.app.stage(scene)
  expect(snapshot()).toEqual(before)
  const quote = { ...plan, slots: [], clips: [], sceneBytes: 128n, targetBytes: 16n, readbackBytes: 0n,
    outputBytes: 0n, preparationPossible: false }
  r.child.send('Planned', quote)
  expect(r.child.of('Grant')).toHaveLength(1)
  expect(snapshot().buffers.preview_bytes).toBe(Number(quote.sceneBytes + quote.targetBytes))
  r.child.send('Ready', { ...ready, outputCount: 1, decoderThreads: 0 })
  r.child.send('Ended', ended)
  expect(r.failures()).toEqual([])
  expect(snapshot()).toEqual(before)
})

test('a completed raster queued for upload outlives its pull deadline', async () => {
  const first = deferred()
  const second = deferred()
  const r = serve(input => input.key === tile.key ? first.result : second.result)
  r.child.send('PictureRequest', q)
  r.child.send('PictureRequest', { ...q, ...other, request: 3n })
  r.clock.tick(1n)
  first.answer(pixels)
  second.answer(pixels)
  await Promise.all([first.result, second.result])
  r.clock.tick(deadlines.graph - 1n)
  expect(r.child.of('PictureAnswer').map(a => a.body.request)).toEqual([q.request])
  r.child.send('PictureReceived', receipt)
  expect(r.child.of('PictureAnswer')[1].body).toMatchObject({ request: 3n, reason: null })
  r.child.send('PictureReceived', { request: 3n })
  expect(r.failures()).toEqual([])
})

test('process loss cancels both an unfinished raster and an outstanding receipt watchdog', () => {
  const r = serve(input => input.key === tile.key ? pixels : deferred().result)
  r.child.send('PictureRequest', q)
  r.child.send('PictureRequest', { ...q, ...other, request: 3n })
  expect(r.clock.pending.size).toBe(2)
  r.child.emit('exit', 1, null)
  expect(r.clock.pending.size).toBe(0)
})

test('a granted candidate cannot answer for a third scope with the same binding', () => {
  const pull = vi.fn(() => pixels)
  const r = serve(pull)
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Planned', replacement)
  r.child.send('PictureRequest', { ...q, scope: { ...next, session: next.session + 1n }, request: 4n })
  expect(pull).not.toHaveBeenCalled()
  expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'answer' } }])
})

test.each(['withdraw', 'move'])('the last opening pull gives the deadline back to Stage on %s', action => {
  const r = serve(() => deferred().result)
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Planned', replacement)
  r.child.send('PictureRequest', { ...q, request: 4n, scope: next })
  r.clock.tick(deadlines.graph - 1n)
  if (action === 'move') r.child.send('PictureOwner', { request: 4n, scope })
  else r.child.send('Withdrawn', { ...withdrawal, request: 4n, scope: next })
  r.clock.tick(1n)
  expect(r.failures()).toEqual([])
  if (action === 'move') r.child.send('PictureReceived', { request: 4n })
  r.clock.tick(deadlines.graph - 1n)
  expect(r.failures()).toMatchObject([{ kind: 'deadline', operation: 'stage', command: 2n }])
})

test('a pull moved to the candidate suspends the opening deadline until settlement', () => {
  const r = serve(() => deferred().result)
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Planned', replacement)
  r.clock.tick(1n)
  r.child.send('PictureRequest', { ...q, request: 4n })
  r.child.send('PictureOwner', { request: 4n, scope: next })
  r.clock.tick(deadlines.graph - 1n)
  expect(r.failures()).toEqual([])
  r.clock.tick(1n)
  expect(r.child.of('PictureAnswer')[0].body.reason).toBe('timeout')
  expect(r.failures()).toEqual([])
})

test.each(['promise', 'timer'])('a wire error sending a picture from a %s becomes a supervised failure', async origin => {
  const d = deferred()
  const r = serve(() => d.result)
  r.child.send('PictureRequest', q)
  const error = new WireError('answer', 'request')
  const send = vi.spyOn(Link.prototype, 'send').mockImplementationOnce(() => { throw error })
  try {
    if (origin === 'timer') r.clock.tick(deadlines.graph)
    else {
      d.answer(pixels)
      await d.result
    }
    expect(send.mock.calls[0][0].kind).toBe('PictureAnswer')
    expect(r.failures()).toEqual([{ kind: 'send', error }])
  } finally { send.mockRestore() }
})

test('Stage sends resolved stored sequences and explicit skips alongside independent title bindings', () => {
  const { app, child, hello } = rig()
  const sequence = {
    key: 73n, directory: 'cache/card', width: 17, height: 9, frames: 49,
    grid: { num: 24000, den: 1001 }, startUs: { num: -2001n, den: 4n }, rate: { num: 3n, den: 2n },
  }
  app.stage({ ...scene, sequences: { card: sequence, skip: null } })
  hello()
  const stage = child.of('Stage')[0].body
  expect(stage.sequences).toEqual([{ layerId: 'card', sequence }, { layerId: 'skip', sequence: null }])
  expect(stage.pictures[0].picture?.key).toBe(tile.key)
})
