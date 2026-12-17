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
  rgba?: { width: number; height: number; pixels: Uint8Array<ArrayBuffer> }
}

export interface NativeViewer {
  open(projectId: string, rootId: string): string
  observe(key: string, sample: ViewerSample): void
  close(key: string): void
}
