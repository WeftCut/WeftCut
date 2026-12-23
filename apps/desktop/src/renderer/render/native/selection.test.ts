import { expect, test, vi } from 'vitest'
import type { PictureIdentity } from '../../../shared/nativeViewer'
import { createSelection } from './selection'

const scope = { view: '1', revision: '1', epoch: '1' }
function picture(position: number): PictureIdentity {
  return { ...scope, positionUs: String(position), id: String(position), transport: 'planes', width: 1, height: 1 }
}

test('a full queue preserves the nearest future, picks the newest due and holds only the selection through breaks', () => {
  const discarded = vi.fn()
  const q = createSelection(3, discarded)
  q.begin(scope)
  const put = (position: number, changes = {}) => {
    const close = vi.fn()
    q.arrive({ ...picture(position), ...changes }, { close })
    return close
  }
  const far = put(40)
  const near = put(20)
  const next = put(30)
  const first = put(10)
  expect(far).toHaveBeenCalledOnce()
  expect(q.tick(9n)).toEqual({ outcome: 'none' })
  expect(q.tick(10n)).toMatchObject({ outcome: 'exact', entry: { position: 10n } })
  expect(q.tick(19n)).toMatchObject({ outcome: 'late', entry: { position: 10n } })
  expect(q.tick(31n)).toMatchObject({ outcome: 'late', entry: { position: 30n } })
  expect(first).toHaveBeenCalledOnce()
  expect(near).toHaveBeenCalledOnce()
  expect(put(5)).toHaveBeenCalledOnce()
  q.begin({ ...scope, epoch: '2' })
  expect(put(35)).toHaveBeenCalledOnce()
  expect(q.tick(0n)).toMatchObject({ outcome: 'hold', entry: { position: 30n } })
  q.begin({ ...scope, revision: '2' })
  expect(put(0)).toHaveBeenCalledOnce()
  expect(put(0, { view: '2', revision: '2' })).toHaveBeenCalledOnce()
  const replacement = put(0, { revision: '2' })
  expect(next).not.toHaveBeenCalled()
  expect(q.tick(0n)).toMatchObject({ outcome: 'exact', entry: { position: 0n } })
  expect(next).toHaveBeenCalledOnce()
  expect(discarded.mock.calls.flat()).toEqual(['space', 'older', 'older', 'stale', 'stale', 'stale'])
  q.clear()
  q.clear()
  expect(replacement).toHaveBeenCalledOnce()
})

test.for([71, 203, 997])('late conversions, breaks and full queues keep one owner and never regress, seed %i', seed => {
  let state = seed
  function pick(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state * n / 0x100000000)
  }
  const limit = 2 + pick(4)
  const q = createSelection(limit, () => {})
  let revision = 1
  let epoch = 1
  let tick = 0
  let selected: PictureIdentity | undefined
  let serial = 0
  const pending: (() => void)[] = []
  const live = new Set<PictureIdentity>()
  const returned = new Set<string>()
  function begin() { q.begin({ ...scope, epoch: String(epoch), revision: String(revision) }) }
  function start() {
    const p = { ...picture(Math.max(0, tick + pick(12) - 3)), id: String(++serial),
      epoch: String(epoch), revision: String(revision) }
    pending.push(() => {
      if (returned.has(p.id)) throw Error('duplicate return')
      returned.add(p.id)
      live.add(p)
      q.arrive(p, { close() { if (!live.delete(p)) throw Error('double close') } })
      if (p.epoch !== String(epoch) || p.revision !== String(revision)) expect(live.has(p)).toBe(false)
    })
  }
  begin()
  for (let i = 0; i < 1000; i++) {
    const action = pick(20)
    if (action < 11) {
      start()
      if (action < 10) pending.splice(pick(pending.length), 1)[0]!()
    } else if (action < 17) {
      tick += pick(4)
      const due = [...live].filter(p => p.epoch === String(epoch) && p.revision === String(revision)
        && Number(p.positionUs) <= tick).sort((a, b) => Number(b.positionUs) - Number(a.positionUs))[0]
      const result = q.tick(BigInt(tick))
      if (due) {
        if (selected?.epoch === due.epoch) expect(BigInt(due.positionUs)).toBeGreaterThanOrEqual(BigInt(selected.positionUs))
        selected = due
      }
      expect(result.outcome).toBe(due ? Number(due.positionUs) === tick ? 'exact' : 'late' : selected ? 'hold' : 'none')
      expect(result.outcome === 'none' ? undefined : result.entry.picture).toBe(selected)
      if (selected) expect(live.has(selected)).toBe(true)
    } else {
      if (action === 19) {
        q.clear()
        selected = undefined
        expect(live.size).toBe(0)
      }
      if (action === 18) revision++
      epoch++
      tick = pick(5)
      begin()
    }
    expect(live.size).toBeLessThanOrEqual(limit)
  }
  for (const finish of pending) finish()
  q.clear()
  expect(live.size).toBe(0)
  expect(returned.size).toBe(serial)
})

test('duplicate positions close on arrival without displacing the original drawable', () => {
  const discard = vi.fn()
  const q = createSelection(2, discard)
  q.begin(scope)
  const first = { close: vi.fn() }
  const duplicate = { close: vi.fn() }
  q.arrive(picture(10), first)
  q.arrive({ ...picture(10), id: '11' }, duplicate)
  expect(duplicate.close).toHaveBeenCalledOnce()
  expect(discard).toHaveBeenCalledWith('older')
  expect(q.tick(10n)).toMatchObject({ outcome: 'exact', entry: { bitmap: first } })
  q.clear()
  expect(first.close).toHaveBeenCalledOnce()
})

test('space goes to the next picture when two are already due, but a break resets what is due', () => {
  const q = createSelection(2, vi.fn())
  q.begin(scope)
  q.tick(20n)
  function burst(epoch: string) {
    return [10, 20, 30].map(pos => {
      const close = vi.fn()
      q.arrive({ ...picture(pos), epoch }, { close })
      return close
    })
  }
  const [oldest, due, future] = burst(scope.epoch)
  expect(oldest).toHaveBeenCalledOnce()
  expect(due).not.toHaveBeenCalled()
  expect(future).not.toHaveBeenCalled()
  q.begin({ ...scope, epoch: '2' })
  const [near, next, far] = burst('2')
  expect(far).toHaveBeenCalledOnce()
  expect(near).not.toHaveBeenCalled()
  expect(next).not.toHaveBeenCalled()
  q.clear()
})

test('a backwards tick cannot borrow a future selection and a new view cannot inherit it', () => {
  const q = createSelection(2, vi.fn())
  const close = vi.fn()
  q.begin(scope)
  q.arrive(picture(10), { close })
  expect(q.tick(10n).outcome).toBe('exact')
  expect(q.tick(9n)).toEqual({ outcome: 'none' })
  expect(q.tick(10n).outcome).toBe('exact')
  q.begin({ ...scope, view: '2' })
  expect(close).toHaveBeenCalledOnce()
  expect(q.tick(10n)).toEqual({ outcome: 'none' })
})
