// Recording contract between the editor window and main. One recording
// at a time; main owns the source list, the one capture grant and the file.

export type RecordingFps = 30 | 60;
/** Tallest output; a smaller source keeps its size. */
export type RecordingSize = 'source' | '1080p' | '720p';
export type RecordingQuality = 'low' | 'medium' | 'high';
/** Seconds counted down between Start and the first recorded moment; 0 starts at once. */
export type RecordingCountdown = 0 | 3 | 5;

/** How every recording is made; kept in app settings. The source is chosen per recording. */
export interface RecordingSettings {
  fps: RecordingFps;
  size: RecordingSize;
  quality: RecordingQuality;
  /** Minimize the editor window when a display recording starts. */
  minimize: boolean;
  /** Show the floating control while recording, where it can be kept out of the picture. */
  float_control: boolean;
  countdown: RecordingCountdown;
}

export const RECORDING_FPS: readonly RecordingFps[] = [30, 60];
export const RECORDING_SAMPLE_RATE = 48000;
export const RECORDING_SIZES: readonly RecordingSize[] = ['source', '1080p', '720p'];
export const RECORDING_QUALITIES: readonly RecordingQuality[] = ['low', 'medium', 'high'];
export const RECORDING_COUNTDOWNS: readonly RecordingCountdown[] = [0, 3, 5];

export const DEFAULT_RECORDING_SETTINGS: RecordingSettings = {
  // 60: pointer moves and scrolling read smoothly; an idle screen costs no more,
  // since a slot that repeats its picture encodes to almost nothing.
  fps: 60,
  size: 'source',
  quality: 'medium',
  // Off: the editor stays usable while it records.
  minimize: false,
  float_control: true,
  countdown: 0,
};

/** Stored or patched settings with every unknown value replaced by its default. */
export function readRecordingSettings(raw: unknown): RecordingSettings {
  const d = DEFAULT_RECORDING_SETTINGS;
  if (!raw || typeof raw !== 'object') return { ...d };
  const stored = raw as Partial<Record<keyof RecordingSettings, unknown>>;
  const among = <T,>(values: readonly T[], value: unknown, fallback: T): T =>
    (values as readonly unknown[]).includes(value) ? (value as T) : fallback;
  return {
    fps: among(RECORDING_FPS, stored.fps, d.fps),
    size: among(RECORDING_SIZES, stored.size, d.size),
    quality: among(RECORDING_QUALITIES, stored.quality, d.quality),
    minimize: typeof stored.minimize === 'boolean' ? stored.minimize : d.minimize,
    float_control: typeof stored.float_control === 'boolean' ? stored.float_control : d.float_control,
    countdown: among(RECORDING_COUNTDOWNS, stored.countdown, d.countdown),
  };
}

export interface RecordingSource {
  id: string;
  kind: 'display' | 'window' | 'camera' | 'picker';
  /** The capturer's own name; a display is shown by `monitor` instead. */
  name: string;
  /**
   * Displays only: 1, 2, … left to right, then top to bottom, where every
   * display source is matched to a monitor; in the capturer's order otherwise.
   * Absent for a source that shows every monitor at once.
   */
  monitor?: number;
  /** Displays only: the monitor's own name where the system reports one, such as its model. */
  label?: string;
  /** Displays only: one source showing every monitor, where the capturer offers no single one. */
  allMonitors?: boolean;
  /** The display the editor window is on. */
  current?: boolean;
}

export type RecordingError =
  /** The system refuses screen capture until the user allows it. */
  | 'permission'
  /** The source list or the capture could not be read. */
  | 'capture'
  /** No project folder to keep the file in. */
  | 'no-project'
  /** Another recording is running. */
  | 'busy'
  /** The staging file could not be written or finished. */
  | 'file';

export type RecordingSourcesReply =
  | { kind: 'sources'; sources: RecordingSource[] }
  /** The system's own dialog picks the source when recording starts (Wayland). */
  | { kind: 'system-picker' }
  | { kind: 'error'; reason: Extract<RecordingError, 'permission' | 'capture'> };

export interface RecordingBegin {
  id: string;
  camera?: boolean;
  /** No picture: the microphone alone, finished as MP3. Grants no display capture. */
  audioOnly?: boolean;
  systemAudio?: boolean;
  audioChannels?: 1 | 2;
  /** Null where the system picks. */
  sourceId: string | null;
  /** What the user named the recording; null names it by date and time. */
  name: string | null;
  minimize: boolean;
  /** Ask for the floating control, with its buttons' names in the UI language; main shows it only where supported. */
  control: RecordingControlLabels | null;
}

export interface RecordingControlLabels {
  stop: string;
  pause: string;
  resume: string;
  /** Cancel during the countdown; it asks main to stop, which cancels a recording not yet started. */
  cancel: string;
  /** Leads the source's name during the countdown. */
  starting: string;
  /** The recorded source's name as the prompt shows it; null leaves the capturer's name. */
  source?: string | null;
}

/**
 * How long a recording has recorded. `startedAt` is `Date.now()` at the first
 * picture, moved forward by the length of every finished pause, so the
 * recorded time is `now - startedAt`, or `pausedAt - startedAt` while paused.
 */
export interface RecordingClock {
  startedAt: number;
  /** `Date.now()` when the running pause began; null while recording. */
  pausedAt: number | null;
}

export function startRecordingClock(now: number): RecordingClock {
  return { startedAt: now, pausedAt: null };
}

/** `clock` after pausing or resuming at `now`; unchanged when it is already in that state. */
export function setRecordingClockPaused(clock: RecordingClock, paused: boolean, now: number): RecordingClock {
  if (paused === (clock.pausedAt !== null)) return clock;
  return paused ? { startedAt: clock.startedAt, pausedAt: now } : { startedAt: clock.startedAt + (now - clock.pausedAt!), pausedAt: null };
}

export function recordedMs(clock: RecordingClock, now: number): number {
  return Math.max(0, (clock.pausedAt ?? now) - clock.startedAt);
}

/** What the floating control window reads once it has loaded. */
export interface RecordingControlState {
  /** Null until the first recorded picture. */
  clock: RecordingClock | null;
  /** Seconds left before the recording starts; null when no countdown runs. */
  countdown: number | null;
  labels: RecordingControlLabels;
  /** The recorded display's or window's name as the prompt listed it; null when it was not listed. */
  sourceName: string | null;
  layoutTheme: string;
}

/** The floating control's whole bridge: read its state, ask to pause, resume or stop. */
export interface RecordingControlApi {
  state(): Promise<RecordingControlState | null>;
  /** The recording started, paused or resumed. */
  onClock(callback: (clock: RecordingClock) => void): void;
  /** The countdown before the recording reached `seconds` left. */
  onCountdown(callback: (seconds: number) => void): void;
  /** Pauses a running recording, resumes a paused one. */
  togglePause(): void;
  stop(): void;
}

export type RecordingBeginReply =
  | { kind: 'armed'; stopShortcut: string | null }
  | { kind: 'error'; reason: RecordingError };

export type RecordingFinishReply =
  /** The finished file, inside the project's Media/ folder: MP4, or MP3 for a recording without picture. */
  | { kind: 'file'; path: string }
  | { kind: 'error'; reason: RecordingError; detail: string; kept: string | null };

export interface RecordingApi {
  permissions(): Promise<{ microphone: boolean; camera: boolean }>;
  /** Names only; the prompt previews the picked source through `preview`. */
  sources(): Promise<RecordingSourcesReply>;
  /** Allows this window's next display capture request, for `sourceId` of the last list only: the prompt's preview. False when refused. */
  preview(sourceId: string): Promise<boolean>;
  /** Opens the staging file and allows this window's next display capture request, for `sourceId` only. */
  begin(request: RecordingBegin): Promise<RecordingBeginReply>;
  /** Armed and counting down: the floating control shows the seconds left. */
  counting(id: string, seconds: number): Promise<void>;
  /** The capture delivered its first picture (its first moment, without one); main minimizes the window if asked to. */
  started(id: string): Promise<void>;
  /** Appends the next slice of the recording; resolves once it is on disk. */
  append(id: string, data: Uint8Array, audio?: boolean): Promise<void>;
  /** Turns the staging files into a seekable MP4, or an MP3 without picture, in Media/. */
  finish(id: string): Promise<RecordingFinishReply>;
  /** Drops the recording and its staging file. */
  cancel(id: string): Promise<void>;
  /** The recording paused or resumed: the floating control follows. */
  paused(id: string, paused: boolean): Promise<void>;
  /** The stop shortcut or the floating control asked to stop recording `id`. */
  onStopRequested(callback: (id: string, by: RecordingStopRequest) => void): () => void;
  /** The floating control asked to pause or resume recording `id`. */
  onPauseRequested(callback: (id: string) => void): () => void;
}

/** What main asks a stop for: the stop shortcut, or the floating control. */
export type RecordingStopRequest = "shortcut" | "control";
/** What stopped a recording: main's two, the File menu or palette command, or the work pill's Stop. */
export type RecordingStopSource = RecordingStopRequest | "command" | "work-pill";
/** What cancelled a countdown: anything that stops a recording, or Esc in the editor. */
export type RecordingCancelSource = RecordingStopSource | "escape";

/** Bits per pixel per frame for each quality. */
export const RECORDING_BITS_PER_PIXEL: Record<RecordingQuality, number> = {
  low: 0.05,
  medium: 0.1,
  high: 0.15,
};

export const RECORDING_MAX_HEIGHT: Record<RecordingSize, number | null> = {
  source: null,
  '1080p': 1080,
  '720p': 720,
};

/** Frames the encoder may hold unencoded before new pictures are skipped. */
export const RECORDING_MAX_ENCODE_QUEUE = 8;

/** A recording seeks to within this many seconds without decoding from its start. */
export const RECORDING_KEYFRAME_SECONDS = 2;

/** What a finished recording reports about itself (status log, ADR 0156). */
export interface RecordingStats {
  width: number;
  height: number;
  fps: RecordingFps;
  codec: string;
  /** The encoder kind asked for; Chromium names no encoder. */
  encoder: 'hardware' | 'software';
  /** Frames in the file. */
  frames: number;
  /** Frames that show a newly captured picture. */
  pictures: number;
  /** Frames that repeat the picture before them: the screen did not change, or a picture was skipped. */
  repeated: number;
  /** Pictures skipped because the encoder was behind. */
  skipped: number;
  /** Pictures that arrived inside a slot another already held. */
  merged: number;
  /** Pictures of another size than the first, fitted into the frame. */
  fitted: number;
}
