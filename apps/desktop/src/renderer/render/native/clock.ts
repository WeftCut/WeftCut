import type { Control, Observation, Open, Opening } from '../../../shared/nativeViewer'

type Reading = {
  target: string
  positionUs: number
  rawUs: number | null
  playing: boolean
  nowMs: number
}

export function createClock(send: (sample: Observation) => void) {
  let open: Open | undefined
  let opening: Opening | undefined
  let epoch = 0n
  let sequence = 0n
  let next = 0
  let last: Reading | undefined
  let interrupted = false
  let requested = false

  function request(playing: boolean) {
    if (requested === playing) return false
    requested = playing
    interrupted = true
    return true
  }

  function control(message: Control) {
    open = message.kind === 'open' ? message : undefined
    if (open) {
      const { view, revision, root, firstEpoch } = open
      opening = { view, revision, root, firstEpoch }
      epoch = BigInt(firstEpoch)
    } else opening = undefined
    last = undefined
    sequence = 0n
    interrupted = false
  }

  function tick(read: Reading) {
    if (!open || !opening) return
    const { target, positionUs, rawUs, nowMs } = read
    const nested = target !== open.root
    const preview = rawUs === null
    const playing = read.playing && !preview
    // A seek can re-enter audio preparation for several ticks. It is one
    // discontinuity, with no intermediate paused observation.
    const moving = requested && !preview
    const changed = !last || last.target !== target || (!nested && (interrupted
      || (!moving && positionUs !== last.positionUs)))
    if (changed && last) {
      epoch++
      sequence = 0n
    }
    last = read
    interrupted = false
    if (nested ? changed : (!moving || playing) && (!sequence || (playing && nowMs >= next))) {
      const stamp = { ...opening, epoch: String(epoch), sequence: String(++sequence),
        pageObservedUs: String(Math.round(nowMs * 1000)) }
      send(nested ? { ...stamp, kind: 'nested' }
        : { ...stamp, kind: 'position', playing, audibleUs: String(Math.round(playing ? rawUs : positionUs)) })
      next = nowMs + open.cadenceMs
    }
    return { opening, epoch: String(epoch), nested, changed, playing }
  }

  return { control, tick, request, interrupt() { interrupted = true } }
}
