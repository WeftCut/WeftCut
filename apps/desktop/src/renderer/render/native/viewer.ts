import { viewerIpc, type BitmapDelivery, type Control, type Opening, type PictureIdentity, type Summary, type Tick } from '../../../shared/nativeViewer'
import { frameIndexRound } from '../../frames'
import type { PageStages } from './stages'
import { createSelection, type Selection } from './selection'

function empty(): Summary {
  return { exact: 0, late: 0, hold: 0, none: 0, stale: 0, older: 0, space: 0, medianFrames: 0, maxFrames: 0 }
}

export function createViewer(report: (opening: Opening, summary: Summary) => void, stages?: PageStages) {
  let selection: ReturnType<typeof createSelection<ImageBitmap>> | undefined
  let last: Selection<ImageBitmap> = { outcome: 'none' }
  let tick: Tick | undefined
  let stats = empty()
  let due = 0
  let interval = 0
  const lag: number[] = []

  function control(message: Control, now: number) {
    if (message.kind === 'clear') {
      selection?.clear()
      stats = empty()
      lag.length = 0
      selection = undefined
      tick = undefined
      last = { outcome: 'none' }
      return
    }
    selection?.begin()
    if (message.kind === 'open' && message.viewer && !selection) {
      selection = createSelection(message.viewer.capacity, reason => { stats[reason]++ })
      interval = message.viewer.summaryMs
      due = now + interval
    }
  }

  function select(opening: Opening, epoch: string, playing: boolean, position: number, now: number, num: number, den: number) {
    if (!selection) return
    last = selection.tick(BigInt(position))
    const { outcome } = last
    const picture = last.outcome === 'none' ? null : last.entry.picture
    tick = { tickUs: String(position), epoch, playing, outcome, picture }
    stats[outcome]++
    if (outcome === 'late' && picture) {
      lag.push(frameIndexRound(position, num, den) - frameIndexRound(Number(picture.positionUs), num, den))
    }
    if (now >= due) {
      if (lag.length) {
        lag.sort((a, b) => a - b)
        const middle = Math.floor(lag.length / 2)
        stats.medianFrames = (lag[middle]! + lag[Math.floor((lag.length - 1) / 2)]!) / 2
        stats.maxFrames = lag[lag.length - 1]!
        lag.length = 0
      }
      report(opening, stats)
      stats = empty()
      due += (1 + Math.floor((now - due) / interval)) * interval
    }
    return last
  }

  return {
    control, select,
    waiting(position: number) {
      if (!selection || !tick) return
      last = selection.tick(BigInt(position))
      tick = { ...tick, tickUs: String(position), outcome: last.outcome }
      return last
    },
    begin(scope?: Pick<PictureIdentity, 'view' | 'revision' | 'epoch'>) { selection?.begin(scope) },
    nested() {
      selection?.clear()
      last = { outcome: 'none' }
      tick = undefined
    },
    arrive(identity: PictureIdentity, bitmap: ImageBitmap) {
      stages?.arrive(identity)
      if (selection) selection.arrive(identity, bitmap)
      else bitmap.close()
    },
    current() { return tick && { tick, selection: last } },
  }
}

export function receivePictures(arrive: (picture: PictureIdentity, bitmap: ImageBitmap) => void) {
  function receive(event: MessageEvent) {
    const port = event.ports[0]
    if (event.source !== window || event.data !== viewerIpc.port || !port) return
    window.removeEventListener('message', receive)
    port.onmessage = ({ data }: MessageEvent<BitmapDelivery>) => {
      arrive(data.picture, data.bitmap)
      port.postMessage(data.picture.id)
    }
  }
  window.addEventListener('message', receive)
}
