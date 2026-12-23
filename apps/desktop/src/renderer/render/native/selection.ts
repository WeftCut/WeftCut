import type { Discard, PictureIdentity } from '../../../shared/nativeViewer'

type Scope = Pick<PictureIdentity, 'view' | 'revision' | 'epoch'>
type Entry<T> = { picture: PictureIdentity, bitmap: T, position: bigint }
export type Selection<T> =
  | { outcome: 'none' }
  | { outcome: 'exact' | 'late' | 'hold', entry: Entry<T> }

// The returned bitmap is borrowed until the next selection or clear.
export function createSelection<T extends { close(): void }>(capacity: number, discarded: (reason: Discard) => void) {
  const queue: Entry<T>[] = []
  let scope: Scope | undefined
  let selected: Entry<T> | undefined
  let lastTick: bigint | undefined

  function current(p: PictureIdentity) {
    return scope && p.view === scope.view && p.revision === scope.revision && p.epoch === scope.epoch
  }

  function drop(entry: Entry<T>, reason: Discard) {
    entry.bitmap.close()
    discarded(reason)
  }

  function begin(next?: Scope) {
    for (const entry of queue.splice(0)) drop(entry, 'stale')
    if (next && selected && next.view !== selected.picture.view) {
      selected.bitmap.close()
      selected = undefined
    }
    scope = next
    lastTick = undefined
  }

  function clear() {
    begin()
    selected?.bitmap.close()
    selected = undefined
  }

  function arrive(picture: PictureIdentity, bitmap: T) {
    const position = BigInt(picture.positionUs)
    const entry = { picture, bitmap, position }
    if (!current(picture)) return drop(entry, 'stale')
    if (selected && current(selected.picture) && position <= selected.position) return drop(entry, 'older')
    const i = queue.findIndex(e => e.position >= position)
    if (i < 0) queue.push(entry)
    else if (queue[i]!.position === position) return drop(entry, 'older')
    else queue.splice(i, 0, entry)
    if (queue.length + Number(!!selected) > capacity) {
      // A burst can also contain several pictures already due.
      const redundant = lastTick !== undefined && queue[1] && queue[1].position <= lastTick
      drop(redundant ? queue.shift()! : queue.pop()!, 'space')
    }
  }

  function tick(position: bigint): Selection<T> {
    lastTick = position
    while (queue[1] && queue[1].position <= position) drop(queue.shift()!, 'older')
    if (queue[0] && queue[0].position <= position) {
      selected?.bitmap.close()
      selected = queue.shift()
    }
    if (!selected) return { outcome: 'none' }
    if (!current(selected.picture)) return { outcome: 'hold', entry: selected }
    if (selected.position > position) return { outcome: 'none' }
    return { outcome: selected.position === position ? 'exact' : 'late', entry: selected }
  }
  return { begin, clear, arrive, tick }
}
