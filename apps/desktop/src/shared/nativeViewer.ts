export interface ViewerSample {
  epoch: number
  audibleUs: number
  playing: boolean
  leadUs: number
}

export interface ViewerPicture {
  type: 'picture'
  epoch: number
  ticket: number
  positionUs: number
  slot?: number
  rgba?: { width: number; height: number; pixels: Uint8Array<ArrayBuffer> }
}

export interface ViewerTextureTag {
  type: 'nativeVideo:picture'
  key: string
  revision: number
  epoch: number
  positionUs: number
  ticket: number
}

export interface ViewerStats {
  published: number
  replaced: number
  cancelled: number
  skipped: number
  late: number
  recoveryUs: number | null
}

export interface NativeViewer {
  open(projectId: string, rootId: string): string
  observe(key: string, sample: ViewerSample): void
  close(key: string): void
}
