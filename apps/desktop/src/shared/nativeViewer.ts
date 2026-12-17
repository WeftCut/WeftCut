export interface ViewerSample {
  epoch: number
  audibleUs: number
  playing: boolean
  leadUs: number
}

export interface NativeViewer {
  open(projectId: string, rootId: string): string
  observe(key: string, sample: ViewerSample): void
  close(key: string): void
}
