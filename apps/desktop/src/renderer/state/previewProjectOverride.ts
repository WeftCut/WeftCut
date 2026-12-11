// PROTOTYPE (proto/review-compare): a project summary the preview composites
// and plays instead of the live one. Only the preview (picture and sound)
// reads it; the timeline, panels and edits keep the live project. While it is
// set, live publications do not reach the preview: a compare is a still view
// of the review baseline.
import { create } from 'zustand'
import type { MediaSummary, ProjectSummary } from '../ipc'
import { useProjectStore } from './projectStore'

interface PreviewOverride {
  summary: ProjectSummary | null
  mediaById: Map<string, MediaSummary>
}

export const usePreviewOverride = create<PreviewOverride>(() => ({ summary: null, mediaById: new Map() }))

export function setPreviewOverride(summary: ProjectSummary | null): void {
  usePreviewOverride.setState({ summary, mediaById: new Map((summary?.media ?? []).map(m => [m.id, m])) })
}

/** The summary the preview draws: the override while one is set. */
export function previewSummary(): ProjectSummary | null {
  return usePreviewOverride.getState().summary ?? useProjectStore.getState().summary
}

export function previewMedia(id: string): MediaSummary | undefined {
  const o = usePreviewOverride.getState()
  return o.summary !== null ? o.mediaById.get(id) : useProjectStore.getState().mediaById.get(id)
}

export function usePreviewSummary(): ProjectSummary | null {
  const override = usePreviewOverride(s => s.summary)
  const live = useProjectStore(s => s.summary)
  return override ?? live
}

export function usePreviewMediaById(): Map<string, MediaSummary> {
  const override = usePreviewOverride(s => (s.summary !== null ? s.mediaById : null))
  const live = useProjectStore(s => s.mediaById)
  return override ?? live
}
