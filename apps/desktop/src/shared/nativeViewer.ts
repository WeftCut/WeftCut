export interface ViewerSample {
  epoch: number
  audibleUs: number
  observedUs: number
  leadUs: number
}

export interface NativeViewer {
  open(projectId: string, rootId: string): string
  observe(key: string, sample: ViewerSample): void
  close(key: string): void
}
