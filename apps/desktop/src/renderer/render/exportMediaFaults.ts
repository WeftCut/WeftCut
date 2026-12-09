// What the export path says when a media item it draws will not open or load:
// `MediaUnreadable { stage: "decode" }`, naming the items (ADR 0192). Preview
// draws an image that failed to load as nothing; export fails instead, for the
// images the exported range draws.
import type { ProjectSummary } from "../ipc";
import { decodeExportFault, type ExportFault, type FaultMedia } from "../../shared/exportFault";
import { ExportFaultError } from "../../shared/exportFaultError";
import { forEachLayerInTime } from "./compositionWalk";

/// An ImageOverlay layer whose image did not load (`CompositionNode.preloadImages`).
export interface ImageLoadFailure {
  layerId: string;
  mediaId: string;
  reason: string;
}

/// A media item as a fault names it, from the summary the export renders.
export function namedMedia(summary: Pick<ProjectSummary, "media">, mediaId: string): FaultMedia {
  const m = summary.media.find((x) => x.id === mediaId);
  return { media_id: mediaId, label: m?.label ?? mediaId, path: m?.path ?? null };
}

/// The fault for the failed images among those the export of `range` draws
/// (enabled, on an enabled track, placed in range, Groups entered through
/// their windows), or null when it draws none of them.
export function failedImagesFault(
  summary: ProjectSummary,
  range: { startUs: number; endUs: number },
  failures: readonly ImageLoadFailure[],
): ExportFault | null {
  if (failures.length === 0) return null;
  const drawn = new Set<string>();
  forEachLayerInTime(summary, summary.root_id, range.startUs, range.endUs, 0, ({ layer }) => {
    if (layer.params.kind === "ImageOverlay") drawn.add(layer.id);
  });
  const failed = failures.filter((f) => drawn.has(f.layerId));
  if (failed.length === 0) return null;
  return {
    error: "MediaUnreadable",
    media: [...new Set(failed.map((f) => f.mediaId))].map((id) => namedMedia(summary, id)),
    stage: "decode",
    detail: failed.map((f) => `image ${f.mediaId} (clip ${f.layerId}): ${f.reason}`).join("; "),
  };
}

/// A decoder open's rejection, as the item that would not open. A rejection
/// a lower layer already names (memory admission) keeps its own kind, and so
/// does a cancel.
export function openFailure(error: unknown, media: FaultMedia, signal?: AbortSignal): unknown {
  if (signal?.aborted || decodeExportFault(error).error !== "ExportFailed") return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new ExportFaultError({ error: "MediaUnreadable", media: [media], stage: "decode", detail });
}
