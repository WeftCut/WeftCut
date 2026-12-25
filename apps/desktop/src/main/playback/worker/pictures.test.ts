import { expect, test, vi } from 'vitest'
import { setup } from '../governor/testing/budgets'
import { decode, Link, WireError, type Body } from '../wire'
import { maxSupplyBytes } from '../wire/codec'
import type { Host } from './contract'
import { ceilings, deadlines, ended, launch, next, park, plan, progress, ready, rig, sample, scope, spec } from './testing/scripted'

const tile = { key: 9n, width: 2, height: 1 }
const pixels = Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 128)
const other = { ...tile, key: 10n }
const frame = { x: -2.5, y: 0.25, width: 10, height: 4 }
const scene = { ...spec, pictures: { heading: tile, cue: { ...tile, frame }, empty: null, other } }
const config = { ...launch, storeBytes: 16n }
const ok = { key: tile.key, error: null }
const fresh = (options: Partial<Host> = {}) => rig({ launch: config, pullPicture: () => pixels, ...options })
function missing(command = 1n, missingKeys = [tile.key], revision = scope.revision): Body<'Refused'> {
  return { scope: { ...scope, revision, session: 0n }, command, previousSceneUsable: true, reason: { refused: { missingKeys } } }
}
function deferred() {
  let answer!: (bytes: Uint8Array) => void
  const result = new Promise<Uint8Array>(resolve => { answer = resolve })
  return { answer, result }
}

test('only requested keys are pulled, one at a time, with one public attempt and callback', async () => {
  const { answer, result } = deferred()
  const pullPicture = vi.fn(() => result)
  const r = fresh({ pullPicture })
  const { child, app } = r
  const writes: Buffer[] = []
  child.stdin.on('data', (bytes: Buffer) => writes.push(bytes))
  const sent = vi.fn()
  app.stage(scene, sent)
  r.hello()
  expect(child.writes.map(m => m.kind)).toEqual(['Hello', 'Retain', 'Stage'])
  expect(child.of('Retain')[0].body.keys).toEqual([9n, 10n])
  const first = child.of('Stage')[0].body
  expect(first.pictures).toEqual([
    { layerId: 'heading', picture: { ...tile, frame: null } },
    { layerId: 'cue', picture: { ...tile, frame } },
    { layerId: 'empty', picture: null },
    { layerId: 'other', picture: { ...other, frame: null } },
  ])
  expect(pullPicture).not.toHaveBeenCalled()
  child.send('Refused', missing(1n, [10n]))
  expect(pullPicture).toHaveBeenCalledExactlyOnceWith(other, expect.any(AbortSignal))
  expect(child.of('Supply')).toEqual([])
  const data = pixels.slice()
  answer(data)
  await result
  data.fill(0)
  expect(child.of('Supply')[0].body).toEqual(other)
  expect([...decode('main', writes.at(-1)!, ceilings).payload]).toEqual([...pixels])
  expect(child.of('Stage')).toHaveLength(1)
  child.send('Supplied', { key: 10n, error: null })
  expect(child.writes.map(m => m.kind)).toEqual(['Hello', 'Retain', 'Stage', 'Supply', 'Retain', 'Stage'])
  expect(child.of('Stage')[1].body).toEqual({ ...first, command: 2n })
  expect(child.of('Retain')[1].body.keys).toEqual([9n, 10n])
  expect(sent).toHaveBeenCalledOnce()
  child.send('Planned', { ...plan, command: 2n })
  child.send('Ready', { ...ready, command: 2n })
  child.send('Ended', { ...ended, command: 2n })
  expect(r.events.map(e => e.kind)).toEqual(['HelloAck', 'Planned', 'Ready', 'Ended'])
  app.stage(spec)
  expect(child.of('Retain').at(-1)?.body.keys).toEqual([])
  expect(child.of('Stage').at(-1)?.body.command).toBe(3n)
  child.exit()
  expect(r.archive().attempts.map(a => a.command)).toEqual([2n, 3n])
})

test('progress cannot start a second pull or retry, and a replacement requests even the same key anew', async () => {
  const old = deferred()
  const current = deferred()
  const pullPicture = vi.fn().mockReturnValueOnce(old.result).mockReturnValueOnce(current.result)
  const r = fresh({ pullPicture })
  r.serve()
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Refused', missing(2n, [9n, 10n], next.revision))
  r.child.send('Progress', progress)
  expect(pullPicture).toHaveBeenCalledTimes(1)
  r.app.stage(scene)
  expect(r.child.of('Stage')).toHaveLength(3)
  expect(pullPicture).toHaveBeenCalledTimes(1)
  r.child.send('Refused', missing(3n))
  expect(pullPicture).toHaveBeenCalledTimes(2)
  old.answer(pixels)
  await old.result
  r.child.send('Progress', progress)
  expect(r.child.of('Supply')).toEqual([])
  expect(r.child.of('Stage')).toHaveLength(3)
  current.answer(pixels)
  await current.result
  r.child.send('Progress', progress)
  expect(r.child.of('Stage')).toHaveLength(3)
  r.child.send('Supplied', ok)
  expect(r.child.of('Stage').map(h => h.body.revision)).toEqual([scope.revision, next.revision, scope.revision, scope.revision])
  expect(r.failures()).toEqual([])
})

test('the worker decides presence again on each stage and each launch', () => {
  const pullPicture = vi.fn(() => pixels)
  for (const r of [fresh({ pullPicture }), fresh({ pullPicture })]) {
    r.hello()
    r.app.stage(scene)
    r.child.send('Refused', missing(1n, [9n, 10n]))
    expect(r.child.of('Supply').map(h => h.body.key)).toEqual([9n])
    r.child.send('Supplied', ok)
    expect(r.child.of('Supply').map(h => h.body.key)).toEqual([9n, 10n])
    r.child.send('Supplied', { key: 10n, error: null })
    r.child.send('Ended', { ...ended, command: 2n })
    r.app.stage(scene)
    r.child.send('Ended', { ...ended, scope: { ...scope, session: 2n }, command: 3n })
    expect(r.child.of('Supply')).toHaveLength(2)
    r.app.stage(scene)
    r.child.send('Refused', missing(4n, [9n]))
    expect(r.child.of('Supply')).toHaveLength(3)
  }
  expect(pullPicture).toHaveBeenCalledTimes(6)
})

test.each(['null', 'throw', 'reject', 'short', 'long', 'timeout', 'absent'])('failed pull %s preserves the serving scene', async cause => {
  const { answer, result } = deferred()
  const pullPicture = vi.fn(() => {
    if (cause === 'throw') throw Error('offline')
    if (cause === 'reject') return Promise.reject(Error('gone'))
    if (cause === 'null') return null
    if (cause === 'timeout') return result
    return new Uint8Array(pixels.length + (cause === 'short' ? -1 : 1))
  })
  const r = fresh({ pullPicture: cause === 'absent' ? undefined : pullPicture })
  r.serve()
  r.app.stage({ ...scene, revision: next.revision })
  r.child.send('Refused', missing(2n, [tile.key], next.revision))
  if (cause === 'timeout') {
    r.clock.tick(deadlines.graph - 1n)
    expect(r.events.at(-1)?.kind).toBe('Ready')
    r.clock.tick(1n)
    answer(pixels)
  }
  await Promise.resolve()
  const error = cause === 'timeout' ? 'timeout' : ['short', 'long'].includes(cause) ? 'length' : 'unavailable'
  expect(r.events.at(-1)).toMatchObject({ kind: 'Unsent', revision: next.revision, picture: { key: tile.key, error } })
  expect(r.child.of('Supply')).toHaveLength(0)
  expect(r.child.of('Stage')).toHaveLength(2)
  expect(r.clock.pending.size).toBe(0)
  expect(r.app.observe(sample)).toBe(true)
  expect(r.child.of('Observe')[0].body.scope).toEqual(scope)
  expect(r.failures()).toEqual([])
})

test.each(['stage', 'shutdown', 'park', 'exit', 'close', 'failure'])('late answers after %s are abandoned', async action => {
  const { answer, result } = deferred()
  const pullPicture = vi.fn((_input: Body<'Supply'>, _signal: AbortSignal) => result)
  const r = fresh({ pullPicture })
  r.hello()
  r.app.stage(scene)
  r.child.send('Refused', missing())
  const signal = pullPicture.mock.calls[0][1]
  if (action === 'stage') r.app.stage({ ...spec, revision: next.revision })
  if (action === 'shutdown') r.app.shutdown('done')
  if (action === 'park') r.app.park()
  if (action === 'exit') r.child.emit('exit', 1, null)
  if (action === 'close') r.child.emit('close', 1, null)
  if (action === 'failure') r.child.stdout.emit('error', Error('lost'))
  expect(signal.aborted).toBe(true)
  answer(pixels)
  await result
  r.clock.tick(deadlines.graph)
  expect(r.child.of('Supply')).toHaveLength(0)
  expect(r.events.some(e => e.kind === 'Unsent')).toBe(false)
  expect(r.child.of('Stage').map(h => h.body.revision)).toEqual(action === 'stage' ? [scope.revision, next.revision] : [scope.revision])
})

test.each([null, 'full'] as const)('supersession during an upload waits for its %s receipt and starts the new probe', error => {
  const r = fresh()
  r.hello()
  r.app.stage(scene)
  r.child.send('Refused', missing(1n, [9n, 10n]))
  r.app.stage({ ...spec, revision: next.revision })
  expect(r.child.of('Stage')).toHaveLength(1)
  r.child.send('Supplied', { key: 9n, error })
  expect(r.child.of('Stage').map(h => h.body.revision)).toEqual([scope.revision, next.revision])
  expect(r.child.of('Supply')).toHaveLength(1)
  expect(r.events.map(e => e.kind)).toEqual(['HelloAck'])
})

test('a parked probe cannot resume when the missing answer crosses Park', () => {
  const r = fresh()
  r.hello()
  r.app.stage(scene)
  r.app.stage({ ...spec, revision: next.revision })
  const m = missing()
  r.child.send('Refused', m)
  r.child.send('Parked', { ...park, scope: m.scope, retiredOutputSet: null })
  expect(r.child.of('Supply')).toHaveLength(0)
  expect(r.child.of('Stage').at(-1)?.body.revision).toBe(next.revision)
  expect(r.failures()).toEqual([])
})

test('a local Supply encoding refusal names the key without failing the link', () => {
  const r = fresh()
  r.hello()
  r.app.stage(scene)
  const send = vi.spyOn(Link.prototype, 'send').mockImplementationOnce(() => { throw new WireError('limit', 'payloadBytes') })
  try {
    r.child.send('Refused', missing())
    expect(r.events.at(-1)).toMatchObject({ kind: 'Unsent', picture: { key: 9n, error: 'bytes' } })
    expect(r.failures()).toEqual([])
    expect(r.app.stage(spec)).toBe(true)
  } finally { send.mockRestore() }
})

test('a worker upload refusal stops the retry and leaves the worker available', () => {
  const r = fresh()
  r.hello()
  r.app.stage(scene)
  r.child.send('Refused', missing())
  r.child.send('Supplied', { key: 9n, error: 'full' })
  expect(r.events.at(-1)).toMatchObject({ kind: 'Unsent', picture: { key: 9n, error: 'full' } })
  expect(r.child.of('Stage')).toHaveLength(1)
  expect(r.clock.pending.size).toBe(0)
  expect(r.app.stage(spec)).toBe(true)
})

test.each(['empty', 'unknown', 'duplicate', 'unordered', 'session', 'repeat'])('invalid missing list %s is a worker failure', why => {
  const r = fresh()
  r.hello()
  r.app.stage(scene)
  if (why === 'repeat') {
    r.child.send('Refused', missing())
    r.child.send('Supplied', ok)
  }
  const keys = why === 'empty' ? [] : why === 'unknown' ? [0n] : why === 'duplicate' ? [9n, 9n] : why === 'unordered' ? [10n, 9n] : [9n]
  const body = missing(why === 'repeat' ? 2n : 1n, keys)
  if (why === 'session') body.scope = scope
  r.child.send('Refused', body)
  expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'answer', path: 'missingKeys' } }])
  expect(r.child.of('Stage')).toHaveLength(why === 'repeat' ? 2 : 1)
  expect(r.child.of('Supply')).toHaveLength(why === 'repeat' ? 1 : 0)
})

test.each(['unsolicited', 'wrong key', 'unseen', 'deadline'])('upload receipts are checked, %s', why => {
  const r = fresh()
  r.hello()
  r.app.stage(scene)
  if (why !== 'unsolicited') r.child.send('Refused', missing())
  if (why === 'deadline') {
    r.clock.tick(deadlines.graph)
    expect(r.failures()).toMatchObject([{ kind: 'deadline', operation: 'stage' }])
  } else {
    r.child.send('Supplied', { key: why === 'wrong key' ? other.key : tile.key, error: null }, why === 'unseen' ? r.child.sent - 1n : r.child.sent)
    expect(r.failures()).toMatchObject([{ kind: 'protocol', error: { violation: 'answer', path: 'supplied' } }])
  }
})

test.each(['full', 'bytes'])('an upload too large for %s is refused locally by key', error => {
  const pullPicture = vi.fn(() => pixels)
  const r = fresh({ launch: { ...config, storeBytes: error === 'full' ? 7n : maxSupplyBytes + 4n }, pullPicture })
  r.hello()
  r.app.stage({ ...spec, pictures: { tile: { ...tile, width: error === 'full' ? 2 : Number(maxSupplyBytes / 4n) + 1 } } })
  r.child.send('Refused', missing())
  expect(pullPicture).not.toHaveBeenCalled()
  expect(r.events.at(-1)).toMatchObject({ kind: 'Unsent', picture: { key: tile.key, error } })
  expect(r.failures()).toEqual([])
})

test('a blocked upload has a separate queue allowance and does not stall serving controls', () => {
  const { answer, result } = deferred()
  const r = fresh({ launch: { ...config, storeBytes: 4096n }, queue: { records: 1, bytes: 512n }, pullPicture: () => result })
  r.serve()
  r.app.stage({ ...spec, pictures: { a: { key: tile.key, width: 32, height: 32 } } })
  r.child.send('Refused', missing(2n))
  const write = r.child.stdin.write.bind(r.child.stdin)
  vi.spyOn(r.child.stdin, 'write').mockImplementationOnce((data: Buffer) => { write(data); return false })
  expect(r.app.observe(sample)).toBe(true)
  answer(new Uint8Array(4096))
  return result.then(() => {
    expect(r.child.of('Supply')).toHaveLength(0)
    expect(r.app.observe({ ...sample, sequence: 2n })).toBe(true)
    r.child.stdin.emit('drain')
    expect(r.child.writes.slice(-2).map(h => h.kind)).toEqual(['Supply', 'Observe'])
    expect(r.failures()).toEqual([])
  })
})

test('the governor receives the retry quote and releases its exact charge', () => {
  const { governor, snapshot } = setup()
  const before = snapshot()
  const r = fresh({ governor, launch: { ...config, mode: 'inspection', maxPayloadBytes: 0n } })
  r.hello()
  r.app.stage(scene)
  r.child.send('Refused', missing())
  r.child.send('Supplied', ok)
  expect(snapshot()).toEqual(before)
  const quote = { ...plan, command: 2n, slots: [], clips: [], sceneBytes: 128n, targetBytes: 16n, readbackBytes: 0n,
    outputBytes: 0n, preparationPossible: false }
  r.child.send('Planned', quote)
  expect(r.child.of('Grant')).toHaveLength(1)
  expect(snapshot().buffers.preview_bytes).toBe(Number(quote.sceneBytes + quote.targetBytes))
  r.child.send('Ready', { ...ready, command: 2n, outputCount: 1, decoderThreads: 0 })
  r.child.send('Ended', { ...ended, command: 2n })
  expect(r.failures()).toEqual([])
  expect(snapshot()).toEqual(before)
})
