import type { FaceWeight } from '../fonts/types'
import type { MotifErrorCode } from './errors'
import type { MotifReaderDiv, MotifReadTiming } from './readerProtocol'

/** Native stage times of one texture-lane read, in milliseconds. */
export interface MotifUploadTiming { read: MotifReadTiming; mapMs: number; acquireMs: number; gpuMs: number }

/** `timing` is present when the texture was read from the frame cache. */
export type MotifTextureFrame = { kind: 'texture'; key: string; token: string; timing?: MotifUploadTiming }
/** `stored` (capture only, always `persisted: true`): the frame is on disk and
 * main sends no pixels. The renderer reads it through its `MotifFrameReader`
 * at its own divisor (ADR 0154). If that read misses, the renderer captures
 * again `afterMiss`, which main never answers `stored` (ADR 0160). */
/** `pixels`: a bitmap host's picture as straight RGBA, `width × height`. */
export type StoredMotifFrame = (
  | MotifTextureFrame
  | { kind: 'pixels'; width: number; height: number; bytes: Uint8Array }
  | { kind: 'stored' }
) & { persisted?: boolean }

/** `motif:capture`'s answer: a frame; `superseded` when the request was
 * withdrawn (a cancel, a closed document, a project switch); or `refused`,
 * with the failure's code and detail, when a resource admission refused its
 * capture (`capacity`) or its Motif is in a state that does not render
 * (`content`: a folder deleted while its captures were in flight). These are
 * replies, not throws: `ipcMain.handle` logs every rejection as an error with
 * its stack, and each of these is routine. The preload turns each back into
 * its MotifError; every other failure still throws. */
export type MotifCaptureReply = StoredMotifFrame | { kind: 'superseded' } | { kind: 'refused'; code: MotifErrorCode; detail: string }

/** `motif:read` (ADR 0154): the Windows texture lane at a Playback Resolution
 * divisor. Export and finalization reads use 1. */
export interface MotifTextureReadRequest { hash: string; frame: number; div: MotifReaderDiv; finalizationToken?: string }
/** The texture lane does not serve this read; the reader takes the utility
 * lane. Not a miss: the frame stays in coverage.
 * - `lane`: the lane is off for this document (no shared textures, a failed
 *   GPU device, import or send) until main sends `MOTIF_TEXTURE_LANE_RESET`
 *   with a newer `generation`.
 * - `read`: this read alone (a frame over the texture limit or the GPU
 *   budget, a held file or mutex, a failed upload).
 * `generation` is the document's lane generation in main, which every
 * `MotifGpuTransport.close` of the document advances. */
export type MotifReadUnavailable = { kind: 'unavailable'; reason: 'lane' | 'read'; generation: number }
/** null is a miss: the frame is absent or invalid and has left coverage. */
export type MotifTextureReadResult = MotifTextureFrame | MotifReadUnavailable | null

export interface MotifCacheAddress { hash: string; frame: number }

/** Why a Motif frame is wanted, highest first: `current` is on screen or in
 * an export, `ahead` is lookahead at or after the playhead, `background` is
 * history behind it, preparation, and previews nobody plays. Admission and
 * main's capture queue serve them in that order. */
export type MotifFramePriority = 'current' | 'ahead' | 'background'

/** A catalog face a capture host registers for a Motif's font props
 * (`./fontProps.ts`), under `family`, the name the prop's list gives it. */
export interface MotifFontFace {
  family: string
  sha256: string
  weight: FaceWeight
  italic: boolean
}

/** The frame a capture renders. */
export interface MotifCaptureArgs {
  motifId: string
  tSec: number
  propsJson: string
  width: number
  height: number
  contentHash: string
  /** The composition fps `tSec` was computed on, as an exact rational. Absent
   * or invalid falls back to 30 (MCP without a project). */
  fpsNum?: number
  fpsDen?: number
  /** The content duration the frame's key was made with, in seconds: the
   * layer's length for a Motif that declares no duration. Every request with
   * an `address` carries it. Absent (a capture with no layer: covers, MCP
   * previews): such a Motif gets its `default_duration_s`. */
  durationS?: number
  /** The faces the frame's key was made with (`./fontProps.ts`). Absent:
   * main resolves the font props against its own catalog. */
  fonts?: MotifFontFace[]
}

/** `motif:capture`: one request for a Motif frame (ADR 0160). */
export interface MotifCaptureRequest extends MotifCaptureArgs {
  /** Names the request for `motif:capture-control`; unique per frame port. */
  requestId: number
  priority: MotifFramePriority
  /** The frame's cache address. Without one, main neither stores the frame,
   * nor answers `stored`, nor shares its capture. */
  address?: MotifCacheAddress
  /** `keep`: main stores the frame and reports whether it did. `offer`
   * (default): main stores it when it has room. */
  store?: 'keep' | 'offer'
  /** Main answered this frame `stored` and the renderer's read of it then
   * missed: main never answers `stored`, so a corrupt file cannot answer
   * again. It captures and offers a write like any display. A first read miss
   * goes without it, so main checks the store and a stale miss captures
   * nothing (ADR 0160). */
  afterMiss?: boolean
  finalizationToken?: string
}

/** A Motif content version as a capture host shows it. */
export interface MotifContentRef { motifId: string; contentHash: string }

/** `motif:presence`: a preview document's Motifs at its playhead, sent when
 * they or the play state change. `visible`: every content version on screen;
 * `next`: the soonest to enter within `presenceLookaheadMs`, in how long (ms)
 * and at what capture size, so main can build its host in time;
 * `playing`: playback is running, so the hosts it names are needed frame
 * after frame. */
export interface MotifPresence {
  visible: MotifContentRef[]
  next: (MotifContentRef & { inMs: number; width: number; height: number }) | null
  playing: boolean
}

/** `motif:capture-control`, sent after its request on the same port. A
 * priority may go down as well as up; a cancel withdraws a queued capture. */
export type MotifCaptureControl =
  | { requestId: number; action: 'cancel' }
  | { requestId: number; action: 'priority'; priority: MotifFramePriority }
