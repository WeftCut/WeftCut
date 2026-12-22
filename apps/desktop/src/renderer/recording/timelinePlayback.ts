// The editor's transport as Play timeline drives it: reads and moves the
// destination's playhead, plays and pauses, reports playback and underrun
// changes, and measures when playback reaches the destination. Thin over the
// playback, playhead and underrun stores; the rules are `recordingStore.ts`'s.
import { activePreviewAudioEngine } from "../render/audio/previewAudioSession";
import { anchorFrameOf, playheadClockUs, seekLocalUs } from "../state/playheadProjection";
import { previewRenderTargetId } from "../state/compositionAnchorStore";
import { transportPause, transportPlay, transportSeek, usePlaybackStore } from "../state/playbackStore";
import { useUnderrunStore } from "../state/underrunStore";

/** Where `compositionId`'s playhead stands on its own clock. */
export function destinationPlayheadUs(compositionId: string): number {
  return playheadClockUs(compositionId);
}

/** Moves the one playhead so `compositionId` reads `localUs`. */
export function seekDestination(compositionId: string, localUs: number): void {
  seekLocalUs(compositionId, localUs);
  // An orphan parks its own axis and leaves the transport where it was; the
  // preview draws the destination, so the transport takes its clock directly.
  if (anchorFrameOf(compositionId) === null) transportSeek(localUs);
}

/** True while the preview, whose transport plays, draws `compositionId`. */
export function previewDraws(compositionId: string): boolean {
  return previewRenderTargetId() === compositionId;
}

/** Plays from the playhead. A bound past every end keeps a playhead already at
 * the material's end there, where an unbounded play would start over from 0. */
export function playTimeline(): void {
  transportPlay(Number.POSITIVE_INFINITY);
}

export function pauseTimeline(): void {
  transportPause();
}

/** Calls `listener` when playback is asked for or let go, and when it starts playing. */
export function subscribePlayback(listener: (change: { requested: boolean; playing: boolean }) => void): () => void {
  return usePlaybackStore.subscribe((next, previous) => {
    if (next.requestedPlaying !== previous.requestedPlaying || next.playing !== previous.playing) {
      listener({ requested: next.requestedPlaying, playing: next.playing });
    }
  });
}

export function timelinePlaying(): boolean {
  return usePlaybackStore.getState().playing;
}

/** Calls `listener` each time the underrun indicator lights. */
export function subscribeUnderrun(listener: () => void): () => void {
  return useUnderrunStore.subscribe((next, previous) => {
    if (next.active && !previous.active) listener();
  });
}

export function underrunActive(): boolean {
  return useUnderrunStore.getState().active;
}

/** When playback's rendering reaches `localUs` on the playing composition, in
 * this page's `performance.now()` ms, and the output latency then; null unless
 * it is playing. */
export function measureCrossing(localUs: number): { crossingMs: number; outputLatencyMs: number } | null {
  const engine = activePreviewAudioEngine();
  const crossingMs = engine?.renderMomentMs(localUs) ?? null;
  return engine && crossingMs !== null ? { crossingMs, outputLatencyMs: engine.outputLatencyMs() } : null;
}
