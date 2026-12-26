import type { ExactTime, TimingFields } from './timeMapping'
import type { MotifPlaybackRequest } from './motifs/baking'
import type { RasterText } from './rasterText'

export const viewerIpc = {
  argument: '--weftcut-native-viewer',
  clockArgument: '--weftcut-native-clock',
  message: 'nativeViewer:message',
  release: 'nativeViewer:release',
  text: 'nativeViewer:text',
  yielded: 'nativeViewer:yielded',
  availability: 'nativeViewer:availability',
  observe: 'nativeViewer:observe',
  summary: 'nativeViewer:summary',
  texture: 'nativeViewer:texture',
  port: 'nativeViewer:port',
} as const

// All wire integers wider than 32 bits travel as decimal strings, including
// through Electron's shared texture tag and the E2E context bridge.
export interface PictureIdentity {
  id: string
  view: string
  revision: string
  epoch: string
  positionUs: string
  delivery: 'bytes' | 'shared-d3d11' | 'shared-iosurface'
  width: number
  height: number
}

export interface Opening {
  view: string
  revision: string
  firstEpoch: string
  root: string
}

export interface PresentationLimits {
  firstMs: number
  stallMs: number
  lagUs: number
  lagWindowMs: number
}

export const pageConditions = ['export', 'hidden', 'nested', 'capture', 'transform', 'effect', 'color',
  'crop', 'path', 'monitor', 'decode'] as const
export const slowReasons = ['first', 'stall', 'lag'] as const
export type PageCondition = typeof pageConditions[number]
export type SlowReason = typeof slowReasons[number]
export type Availability = 'available' | PageCondition | (ViewRevision & { reason: SlowReason })
export type ViewEnd = 'refused' | 'denied' | 'failed' | 'ended' | 'parked'
export type GiveBack = ViewEnd | PageCondition | SlowReason | 'draw' | 'none'
export interface Screen {
  owner: 'engine' | 'pixi' | 'yielded'
  waitingForClear: boolean
  waits: number
  clearTimeouts: number
  reports: number
  yields: number
  taken: number
  yieldGiveBacks: Partial<Record<GiveBack, number>>
  snapshotMs: number | null
  yieldToPictureMs: number | null
  reason: GiveBack | 'preparing' | 'waiting' | null
  positionUs: number
  picture: PictureIdentity | null
  tick: Tick | null
  ticks: Record<Outcome, number>
  giveBacks: Partial<Record<GiveBack, number>>
  ownerCompositeCount: number
  submitted?: PictureIdentity | null
  renderFailures?: number
}

export type Open = Opening & {
  kind: 'open'
  cadenceMs: number
  viewer?: { capacity: number, summaryMs: number, limits: PresentationLimits }
}

export type ViewRevision = Pick<Opening, 'view' | 'revision'>
export type Control = Open
  | { kind: 'preparing', scope?: ViewRevision }
  | { kind: 'clear', reason?: ViewEnd, makeRoom?: ViewRevision & { firstMs: number } }

export interface TextDescription {
  key: string
  width: number
  height: number
  frame: { x: number, y: number, width: number, height: number }
}

export interface MotifInput {
  layerId: string
  listed: boolean
  durationUs: number
  grid: ExactTime
  view: TimingFields & {
    motif_id: string
    props: Record<string, unknown>
    src_in_us: number
    media_keys?: Record<string, string>
  }
}

export interface MotifDescription {
  cacheKey: string
  width: number
  height: number
  frames: number
  grid: ExactTime
  startUs: ExactTime
  rate: ExactTime
}

export type MotifDecision = MotifDescription | { reason: string }

export type PictureCommand =
  | ({ kind: 'bake' } & MotifPlaybackRequest)
  | { kind: 'motifs', id: string, layers: MotifInput[] }
  | { kind: 'describe', id: string, text: RasterText }
  | { kind: 'raster', id: string, description: string }
  | { kind: 'forget', ids: string[] }

export type TextAnswer =
  | { kind: 'description', id: string, picture: TextDescription | null }
  | { kind: 'pixels', id: string, bytes: Uint8Array }
  | { kind: 'unavailable' | 'faceUnavailable', id: string }
  | { kind: 'fonts', ids: string[] }

export type PictureAnswer = TextAnswer
  | { kind: 'sequences', id: string, decisions: MotifDecision[] }
  | { kind: 'motifsChanged', id: string }

export type ViewerMessage = Control | PictureCommand | { kind: 'picture', picture: PictureIdentity, bytes: Uint8Array }
export type TextureTag = { type: typeof viewerIpc.texture, picture: PictureIdentity }
export type ViewerRelease = PictureIdentity['id']

export type Observation = Opening & { epoch: string, sequence: string, pageObservedUs: string } & (
  | { kind: 'nested' }
  | { kind: 'position', audibleUs: string, playing: boolean }
)

export type Outcome = 'exact' | 'late' | 'hold' | 'none'
export type Discard = 'stale' | 'older' | 'space'
export type Summary = Record<Outcome | Discard, number> & { medianFrames: number, maxFrames: number }

export interface BitmapDelivery { picture: PictureIdentity, bitmap: ImageBitmap }

declare global {
  interface Window { __weftcutClock?: ClockBridge }
}

export interface ClockBridge {
  connect(control: (message: Control) => void): void
  observe(sample: Observation): void
  text?(receive: (command: PictureCommand) => void): void
  answerText?(answer: PictureAnswer): void
  availability?(value: Availability): void
  yielded?(scope: ViewRevision): void
  preloadStages?(): StageSnapshot<PreloadStage>
  summary?(opening: Opening, summary: Summary): void
}

export interface Tick {
  tickUs: string
  epoch: string
  playing: boolean
  outcome: Outcome
  picture: PictureIdentity | null
}
export type ReadPicture = (points: [number, number][]) => (Tick & { pixels: number[][] }) | null

// Leave room beyond the benchmark's 20 seconds at 120 Hz.
export const pictureLimit = 4096

export function pictureNow() {
  return performance.timeOrigin + performance.now()
}

export interface StageSnapshot<T> { rows: T[], overwritten: number }

export function pictureRing<T>(initialize?: () => T) {
  const rows = initialize ? Array.from({ length: pictureLimit }, initialize) : new Array<T>(pictureLimit)
  let count = 0
  return {
    get next() { return rows[count % pictureLimit] },
    push(row: T) { rows[count++ % pictureLimit] = row },
    get overwritten() { return Math.max(0, count - pictureLimit) },
    snapshot(): StageSnapshot<T> {
      const start = this.overwritten
      return { overwritten: start, rows: Array.from({ length: count - start }, (_, i) => rows[(start + i) % pictureLimit]!) }
    },
  }
}

export interface PreloadStage {
  picture: PictureIdentity
  received: number
  dequeued?: number
  converting?: number
  converted?: number
  posted?: number
}
