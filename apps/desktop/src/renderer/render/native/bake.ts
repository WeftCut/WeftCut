import type { MotifPlaybackRequest } from '../../../shared/motifs/baking'

// The picture service spans preview remounts. A new demand session reads
// the outstanding request when it builds its first plan.
let request: MotifPlaybackRequest | undefined
const listeners = new Set<() => void>()

export function playbackBake() { return request }

export function subscribePlaybackBake(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setPlaybackBake(next?: MotifPlaybackRequest) {
  if (request === next) return
  request = next
  for (const listener of listeners) listener()
}
