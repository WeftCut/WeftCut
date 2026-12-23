export const viewerIpc = {
  argument: '--weftcut-native-viewer',
  testArgument: '--weftcut-native-viewer-test',
  message: 'nativeViewer:message',
  release: 'nativeViewer:release',
  texture: 'nativeViewer:texture',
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

// Open sets the delivery floor for a new document. Keep the newest picture
// across seeks, play-state changes and revisions until its replacement arrives.
// Clear through the given ID on refusal, denial, failure or view end, so a
// late texture cannot revive a cleared picture or displace a newer one.
export type ViewerMessage =
  | { kind: 'open' | 'clear', through: string }
  | { kind: 'picture', picture: PictureIdentity, bytes: Uint8Array }

export type TextureTag = { type: typeof viewerIpc.texture, picture: PictureIdentity }
export type ViewerRelease = PictureIdentity['id']

export type ReadPicture = (points: [number, number][]) =>
  (PictureIdentity & { pixels: number[][] }) | null
