// Where a take recorded against the playing timeline starts on it, so what was
// said lands where it was heard (docs/features.md § Recording, ADR 0202).
import { snapFrameCeil } from "../eval";

export interface TakeTiming {
  /** The destination: composition time on its frame grid. */
  destinationUs: number;
  /** When the recording's clock started (its slot 0), in this page's `performance.now()` ms. */
  clockStartMs: number;
  /** When playback's rendering reached the destination, in the same time base; null when it never did. */
  crossingMs: number | null;
  /** Rendering to speaker. */
  outputLatencyMs: number;
  /** Microphone to the recording's sound stamps. */
  inputLatencyMs: number;
  fpsNum: number;
  fpsDen: number;
}

/** A clip start on the composition's frame grid, and how far into the take the clip starts. */
export interface TakePlacement {
  tStartUs: number;
  srcInUs: number;
}

/**
 * The clip start that puts each moment of the take where the voice in it
 * heard the timeline: destination + (clock start − crossing) − (output +
 * input latency). A start before 0 trims the head instead; a start between
 * frames goes to the next frame and trims the part of a frame it passed, so
 * the take stays aligned to the microsecond.
 *
 * LANDMINE — the latency terms compensate the audio device and OS, not the
 * app: the speaker sounds the timeline after it is rendered, and the
 * microphone's sound is stamped after it was spoken. Both are the platform's
 * own estimates (ADR 0202); one it does not report arrives as 0, and the voice
 * then lands that much late.
 */
export function alignTake(timing: TakeTiming): TakePlacement {
  const { destinationUs, clockStartMs, crossingMs, outputLatencyMs, inputLatencyMs } = timing;
  if (crossingMs === null) return { tStartUs: destinationUs, srcInUs: 0 };
  const exactUs = destinationUs + Math.round((clockStartMs - crossingMs - outputLatencyMs - inputLatencyMs) * 1000);
  if (exactUs < 0) return { tStartUs: 0, srcInUs: -exactUs };
  const tStartUs = snapFrameCeil(exactUs, timing.fpsNum, timing.fpsDen);
  return { tStartUs, srcInUs: tStartUs - exactUs };
}
