export const viewerIpc = {
  argument: '--weftcut-native-viewer',
  clockArgument: '--weftcut-native-clock',
  message: 'nativeViewer:message',
  release: 'nativeViewer:release',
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
  transport: 'planes' | 'shared-d3d11'
  width: number
  height: number
}

export interface Opening {
  view: string
  revision: string
  firstEpoch: string
  root: string
}

export type Open = Opening & {
  kind: 'open'
  cadenceMs: number
  viewer?: { capacity: number, summaryMs: number }
}

export type Control = Open | { kind: 'preparing' | 'clear' }
export type ViewerMessage = Control | { kind: 'picture', picture: PictureIdentity, bytes: Uint8Array }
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
