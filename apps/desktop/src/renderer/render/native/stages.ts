import { pictureNow, pictureRing, type PictureIdentity } from '../../../shared/nativeViewer'

export interface PageStage {
  picture?: PictureIdentity
  arrived: number
  tick?: number | undefined
  drawing?: number | undefined
  drawn?: number | undefined
  updated?: number | undefined
  rendering?: number | undefined
  rendered?: number | undefined
}

export function createPageStages() {
  const ring = pictureRing<PageStage>(() => ({ arrived: 0 }))
  const records = new Map<PictureIdentity, PageStage>()
  return {
    arrive(picture: PictureIdentity) {
      const arrived = pictureNow()
      const row = ring.next!
      if (row.picture) records.delete(row.picture)
      row.picture = picture
      row.arrived = arrived
      row.tick = row.drawing = row.drawn = row.updated = row.rendering = row.rendered = undefined
      records.set(picture, row)
      ring.push(row)
    },
    pending(picture: PictureIdentity | null) {
      const row = picture && records.get(picture)
      return row && row.rendered === undefined ? row : undefined
    },
    snapshot: () => ring.snapshot(),
  }
}

export type PageStages = ReturnType<typeof createPageStages>
