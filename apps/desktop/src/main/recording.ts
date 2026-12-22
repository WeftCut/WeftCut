// Main's side of recording: the source list, the one display-capture
// grant, the staging file and its finish into the project's Media/ folder.
// Encoding runs in the editor window (renderer/recording).
import { RecordingShortcuts } from './systemShortcuts';
import type { KeybindingsMap } from '../shared/keybindings';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, screen, systemPreferences } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent, Session, WebContents } from 'electron';
import { hardenWindow, markInternalWindow, userFacingWindows } from './windows';
import { foldCase, MEDIA, portableFileName } from '../shared/projectPath';
import { toNative } from './state/projectPathNative';
import { LAYOUT_THEMES, readLayoutTheme } from '../shared/layout-theme';
import {
  type RecordingBegin,
  RECORDING_COUNTDOWNS,
  RECORDING_SAMPLE_RATE,
  setRecordingClockPaused,
  startRecordingClock,
  type RecordingBeginReply,
  type RecordingClock,
  type RecordingControlLabels,
  type RecordingControlState,
  type RecordingError,
  type RecordingFinishReply,
  type RecordingSource,
  type RecordingSourcesReply,
  type RecordingStopRequest,
} from '../shared/recording';

export interface RecordingDependencies {
  shortcuts?: RecordingShortcuts;
  keybindings?: () => KeybindingsMap;
  /** The session the editor window loads in. */
  session(): Session;
  /** The open project's folder, or null with none open. */
  projectDir(): Promise<string | null>;
  /** The bundled ffmpeg executable. */
  ffmpeg(): string;
  /** Hands a child to the native guard that ends it with the app (ADR 0155). */
  guard(pid: number): boolean;
  release(pid: number): void;
  log(line: string): void;
  now(): Date;
  /** The UI scale the floating control is drawn at. */
  layoutTheme(): string;
  /** Windows: for each window handle, whether the window keeps itself out of captures. */
  excludedFromCapture(handles: number[]): boolean[];
}

interface Staging {
  staging: string;
  /** The encoded video; null for a recording without picture, whose sound is all it has. */
  file: fs.promises.FileHandle | null;
  audio: { file: fs.promises.FileHandle; channels: 1 | 2 } | null;
}

interface Recording extends Staging {
  id: string;
  owner: BrowserWindow;
  sender: WebContents;
  /** The source the next capture request of `sender` may have; null once used. */
  grant: { sourceId: string | null; systemAudio?: boolean } | null;
  /** The project the recording was started in; it goes there or nowhere. */
  projectDir: string;
  /** The file name the user asked for; null names the file by its finish time. */
  fileName: string | null;
  format: RecordingFormat;
  gone(): void;
  minimized: boolean;
  finishing: boolean;
  control: Control | null;
}

/** The floating control of one recording: a small window with the recorded time, Pause and Stop. */
interface Control {
  win: BrowserWindow;
  labels: RecordingControlLabels;
  /** The source's name in the last source list; null for a source that was not in it. */
  sourceName: string | null;
  /** Null until the first recorded picture. */
  clock: RecordingClock | null;
  /** Seconds left before the recording starts; null when no countdown runs. */
  countdown: number | null;
}

/** macOS answers a source request only after the user decides its permission prompt. */
const SOURCES_TIMEOUT_MS = 8000;
/** The floating control at UI scale 1 (wider when it names its source), and its gap to the bottom of the work area. */
const CONTROL = { width: 152, namedWidth: 296, height: 36, margin: 24 };

// A display recording includes the app's own windows, always-on-top ones too.
// Content protection takes a window out of the picture on Windows and macOS
// only; on Linux it does nothing, so the floating control does not exist there
// (docs/notes/screen-recording-capture-2026-12-10.md).
function controlSupported(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function wayland(): boolean {
  if (process.platform !== 'linux') return false;
  const ozone = app.commandLine.getSwitchValue('ozone-platform');
  return ozone === 'wayland' || (ozone !== 'x11' && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'));
}

type DisplayLike = Pick<Electron.Display, 'id' | 'bounds'> & Partial<Pick<Electron.Display, 'label'>>;
type ScreenSourceLike = Pick<Electron.DesktopCapturerSource, 'id' | 'display_id'>;

/**
 * Each display source's monitor, and its number as the prompt shows it.
 *
 * The capturer names displays "Entire screen" or "Screen 1", "Screen 2", in an
 * order of its own that says nothing of where each one is. Where every display
 * source is matched to a monitor, monitors are numbered by position: left to
 * right, then top to bottom. Otherwise the capturer's order is all there is.
 * One unmatched source while the system has several monitors is the capturer's
 * whole desktop, every monitor in one picture: it gets no number.
 */
export function numberMonitors<D extends DisplayLike>(
  screens: readonly ScreenSourceLike[],
  displays: readonly D[],
): Map<string, { display: D | undefined; monitor: number | null; allMonitors: boolean }> {
  const matched = screens.map(source =>
    displays.find(d => String(d.id) === source.display_id) ?? (displays.length === 1 ? displays[0] : undefined));
  const result = new Map<string, { display: D | undefined; monitor: number | null; allMonitors: boolean }>();
  if (screens.length === 1 && !matched[0] && displays.length > 1) {
    result.set(screens[0]!.id, { display: undefined, monitor: null, allMonitors: true });
    return result;
  }
  const order = screens.map((_source, i) => i);
  if (matched.every(display => display !== undefined)) {
    order.sort((a, b) => matched[a]!.bounds.x - matched[b]!.bounds.x || matched[a]!.bounds.y - matched[b]!.bounds.y);
  }
  order.forEach((i, n) => result.set(screens[i]!.id, { display: matched[i], monitor: n + 1, allMonitors: false }));
  return result;
}

/** What a recording is finished as: MP4 with a picture, MP3 without. */
export type RecordingFormat = 'mp4' | 'mp3';

/** `Recording 2026-01-02 15.04.05.mp4`: sorts by time and is portable on every file system. */
export function recordingFileName(at: Date, format: RecordingFormat = 'mp4'): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `Recording ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ` +
    `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}.${format}`;
}

/**
 * The file name for a recording the user named, or null when the name holds
 * nothing to keep. Leading dots go (a dot file is hidden on macOS and Linux);
 * `portableFileName` rewrites the rest when the file is placed.
 */
export function namedRecordingFileName(name: string, format: RecordingFormat = 'mp4'): string | null {
  const title = name.trim().replace(new RegExp(`\\.${format}$`, 'i'), '').replace(/^[. ]+/, '').trim();
  return title === '' ? null : `${title}.${format}`;
}

/** Preserve every video packet on the recording grid, including when adding sound. */
export function finishArguments(staging: string, output: string, channels?: 1 | 2): string[] {
  return ['-y', '-hide_banner', '-nostats', '-loglevel', 'error', '-i', staging,
    ...(channels ? ['-f', 's16le', '-ar', String(RECORDING_SAMPLE_RATE), '-ac', String(channels), '-i', staging + '.pcm',
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', channels === 2 ? '192k' : '128k']
      : ['-map', '0:v:0', '-c', 'copy']),
    '-movflags', '+faststart+write_colr', '-f', 'mp4', output];
}

/** A recording without picture: its PCM sound as MP3, at the bit rate a recording's AAC track takes. */
export function finishAudioArguments(pcm: string, output: string, channels: 1 | 2): string[] {
  return ['-y', '-hide_banner', '-nostats', '-loglevel', 'error',
    '-f', 's16le', '-ar', String(RECORDING_SAMPLE_RATE), '-ac', String(channels), '-i', pcm,
    '-c:a', 'libmp3lame', '-b:a', channels === 2 ? '192k' : '128k', '-f', 'mp3', output];
}

export function registerRecording(deps: RecordingDependencies): void {
  const shortcuts = deps.shortcuts ?? new RecordingShortcuts(globalShortcut);
  let current: Recording | null = null;
  /** The last source list: each source's name, and the display behind a display source. */
  const listedSources = new Map<string, { name: string; display: number | null }>();
  /** The prompt's preview: the one source the page's next capture request may have. */
  let preview: { sender: WebContents; sourceId: string } | null = null;

  const owned = (e: IpcMainInvokeEvent): BrowserWindow | null => {
    const owner = BrowserWindow.fromWebContents(e.sender);
    return e.senderFrame === e.sender.mainFrame && owner && userFacingWindows().includes(owner) ? owner : null;
  };
  const mine = (e: IpcMainInvokeEvent, id: unknown): Recording | null =>
    current && current.id === id && current.sender === e.sender && e.senderFrame === e.sender.mainFrame ? current : null;

  // Names only. For thumbnails Chromium captures every window before it
  // answers, and on Windows one window excluded from capture holds that answer
  // 5 s and leaves every other window without a picture
  // (docs/notes/screen-recording-capture-2026-12-10.md). The prompt previews
  // the picked source through a capture of its own instead.
  const listSources = async (types: Array<'screen' | 'window'>): Promise<Electron.DesktopCapturerSource[]> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        desktopCapturer.getSources({ types, thumbnailSize: { width: 0, height: 0 } }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('source list timed out')), SOURCES_TIMEOUT_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // The editor's session grants display capture to nothing but what main has
  // armed: the armed window's top frame, once, for the armed source. That is a
  // recording, or the prompt's preview of one listed source.
  deps.session().setDisplayMediaRequestHandler((request, callback) => {
    const recording = current;
    let grant: Recording['grant'] = null;
    if (recording?.grant && !recording.sender.isDestroyed() && request.frame === recording.sender.mainFrame) {
      grant = recording.grant;
      recording.grant = null;
    } else if (preview && !preview.sender.isDestroyed() && request.frame === preview.sender.mainFrame) {
      grant = { sourceId: preview.sourceId };
      preview = null;
    }
    if (!grant) {
      callback({});
      return;
    }
    const granted = grant;
    void (async () => {
      try {
        // Only the picked source's kind; null is the Wayland system dialog, which offers both.
        const kind = granted.sourceId?.startsWith('screen:') ? 'screen' : granted.sourceId?.startsWith('window:') ? 'window' : null;
        const sources = await listSources(kind ? [kind] : ['screen', 'window']);
        // Under Wayland the system dialog has already picked: one source comes back.
        const source = granted.sourceId === null ? sources[0] : sources.find(s => s.id === granted.sourceId);
        callback(source ? { video: source, ...(granted.systemAudio && request.audioRequested ? { audio: 'loopback' as const } : {}) } : {});
      } catch (error) {
        deps.log(`[recording] capture request failed: ${String(error).slice(0, 256)}`);
        callback({});
      }
    })();
  });

  const label = (value: unknown): value is string => typeof value === 'string' && value.length <= 100;

  /** Asks the page to stop: what the shortcut and the floating control both do. */
  const requestStop = (recording: Recording, by: RecordingStopRequest): void => {
    if (current !== recording || recording.sender.isDestroyed()) return;
    if (recording.minimized && !recording.owner.isDestroyed()) recording.owner.restore();
    recording.sender.send('recording:stop-requested', recording.id, by);
  };

  /** Bottom centre of the recorded display, or of the editor's display for a window recording. */
  const controlBounds = (owner: BrowserWindow, source: { display: number | null } | undefined): Electron.Rectangle => {
    const scale = LAYOUT_THEMES[readLayoutTheme(deps.layoutTheme())].fontScale;
    const width = Math.round((source ? CONTROL.namedWidth : CONTROL.width) * scale);
    const height = Math.round(CONTROL.height * scale);
    const display = screen.getAllDisplays().find(d => d.id === source?.display) ?? screen.getDisplayMatching(owner.getBounds());
    const area = display.workArea;
    return {
      x: Math.round(area.x + (area.width - width) / 2),
      y: Math.round(area.y + area.height - height - CONTROL.margin * scale),
      width, height,
    };
  };

  /** Builds the floating control hidden; `recording:started` shows it. */
  /** `sourceName` is the source as the prompt showed it; null falls back to the capturer's name. */
  const openControl = (owner: BrowserWindow, sourceId: string | null, labels: RecordingControlLabels,
    sourceName: string | null): Control => {
    const source = sourceId === null ? (sourceName ? { name: sourceName, display: null } : undefined) : listedSources.get(sourceId);
    const win = new BrowserWindow({ ...controlBounds(owner, source), show: false, frame: false,
      thickFrame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      // Never takes focus: a click on it leaves the recorded app in front.
      focusable: false, acceptFirstMouse: true, skipTaskbar: true, backgroundColor: '#18181b',
      webPreferences: { preload: path.join(import.meta.dirname, '../preload/recordingControl.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
        backgroundThrottling: false },
    });
    markInternalWindow(win); // must happen before the window loads anything
    hardenWindow(win, { allowExternalOpen: false });
    win.setMenu(null);
    // Before the window is ever shown: no recorded picture may contain it.
    win.setContentProtection(true);
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setAlwaysOnTop(true, 'screen-saver');
    const dev = process.env.ELECTRON_RENDERER_URL;
    const load = dev ? win.loadURL(new URL('/recording-control.html', dev).href)
      : win.loadFile(path.join(import.meta.dirname, '../renderer/recording-control.html'));
    // The recording goes on without its control: the shortcut and the editor still stop it.
    load.catch(error => {
      deps.log(`[recording] floating control failed to load: ${String(error).slice(0, 256)}`);
      if (!win.isDestroyed()) win.destroy();
    });
    win.webContents.once('render-process-gone', () => { if (!win.isDestroyed()) win.destroy(); });
    return { win, labels, sourceName: source ? (sourceName ?? source.name) : null, clock: null, countdown: null };
  };
  const controlOf = (e: IpcMainInvokeEvent | IpcMainEvent): Recording | null => {
    const win = current?.control?.win;
    return current && win && !win.isDestroyed() && e.sender === win.webContents && e.senderFrame === e.sender.mainFrame ? current : null;
  };

  const closeStaging = async ({ file, audio }: Staging): Promise<void> => {
    await file?.close().catch(() => {});
    await audio?.file.close().catch(() => {});
  };
  /** Ends `recording` on main's side; the staging files stay for the caller to keep or remove. */
  const release = async (recording: Recording): Promise<void> => {
    if (current === recording) {
      current = null;
      shortcuts.release();
    }
    if (recording.control && !recording.control.win.isDestroyed()) recording.control.win.destroy();
    recording.control = null;
    recording.owner.removeListener('closed', recording.gone);
    recording.sender.removeListener('render-process-gone', recording.gone);
    await closeStaging(recording);
  };
  const removeStaging = async (recording: Staging): Promise<void> => {
    await fs.promises.rm(recording.staging, { force: true }).catch(() => {});
    if (recording.audio) await fs.promises.rm(recording.staging + '.pcm', { force: true }).catch(() => {});
  };
  const discard = async (recording: Recording): Promise<void> => {
    await release(recording);
    await removeStaging(recording);
  };

  const allowed = async (kind: 'microphone' | 'camera'): Promise<boolean> => {
    if (process.platform === 'linux') return true;
    const status = systemPreferences.getMediaAccessStatus(kind);
    if (status === 'not-determined' && process.platform === 'darwin') {
      return systemPreferences.askForMediaAccess(kind);
    }
    return status !== 'restricted' && status !== 'denied';
  };
  let checking: Promise<{ microphone: boolean; camera: boolean }> | null = null;
  ipcMain.handle('recording:permissions', async e => {
    if (!owned(e)) throw new Error('No recording window');
    // macOS owns the prompts. Serialize them and share an outstanding check across dialog mounts.
    checking ??= (async () => ({
      microphone: await allowed('microphone').catch(() => false),
      camera: await allowed('camera').catch(() => false),
    }))().finally(() => { checking = null; });
    return checking;
  });

  ipcMain.handle('recording:sources', async (e): Promise<RecordingSourcesReply> => {
    const owner = owned(e);
    if (!owner) return { kind: 'error', reason: 'capture' };
    if (wayland()) return { kind: 'system-picker' };
    let listed: Electron.DesktopCapturerSource[];
    try {
      // Asked even when macOS reports the access denied: it reports that before
      // it was ever asked too, and only a request makes it show its prompt and
      // list the app in its privacy settings.
      // Two calls, never one for both kinds: on X11 with no window to list
      // (no window manager), Electron's combined call now and then answers
      // with no source at all, displays included.
      listed = (await Promise.all([listSources(['screen']), listSources(['window'])])).flat();
    } catch {
      // Without access macOS refuses the request, or holds it while its prompt is open.
      const denied = process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted';
      return { kind: 'error', reason: denied ? 'permission' : 'capture' };
    }
    // A window that keeps itself out of captures is no source: it records as
    // nothing, and Chromium waits 5 s on its first picture and holds the next
    // capture meanwhile (docs/notes/screen-recording-capture-2026-12-10.md).
    if (process.platform === 'win32') {
      const windows = listed.filter(source => source.id.startsWith('window:'));
      const excluded = deps.excludedFromCapture(windows.map(source => Number(source.id.split(':')[1])));
      const hidden = new Set(windows.filter((_source, i) => excluded[i]));
      listed = listed.filter(source => !hidden.has(source));
    }
    const displays = screen.getAllDisplays();
    const here = screen.getDisplayMatching(owner.getBounds()).id;
    const monitors = numberMonitors(listed.filter(source => source.id.startsWith('screen:')), displays);
    const sources: RecordingSource[] = [];
    listedSources.clear();
    preview = null;
    for (const source of listed) {
      if (source.id.startsWith('screen:')) {
        const { display, monitor, allMonitors } = monitors.get(source.id)!;
        listedSources.set(source.id, { name: source.name, display: display?.id ?? null });
        sources.push({
          id: source.id, kind: 'display', name: source.name,
          ...(monitor !== null ? { monitor } : {}),
          ...(allMonitors ? { allMonitors } : {}),
          ...(display ? {
            ...(display.label?.trim() ? { label: display.label.trim().slice(0, 100) } : {}),
            current: display.id === here,
          } : {}),
        });
      } else {
        listedSources.set(source.id, { name: source.name, display: null });
        sources.push({ id: source.id, kind: 'window', name: source.name });
      }
    }
    // The display the editor is on leads; windows follow the displays.
    sources.sort((a, b) => Number(b.kind === 'display') - Number(a.kind === 'display') || Number(!!b.current) - Number(!!a.current));
    return { kind: 'sources', sources };
  });

  // Arms the prompt's preview: this window's next capture request gets
  // `sourceId`, a source of the list it was just given, and nothing else.
  ipcMain.handle('recording:preview', (e, sourceId: unknown): boolean => {
    if (!owned(e) || current || typeof sourceId !== 'string' || !listedSources.has(sourceId)) return false;
    preview = { sender: e.sender, sourceId };
    return true;
  });

  ipcMain.handle('recording:begin', async (e, request: RecordingBegin): Promise<RecordingBeginReply> => {
    const owner = owned(e);
    if (!owner || !request || typeof request.id !== 'string' || !request.id || request.id.length > 100 ||
      !(request.sourceId === null || (typeof request.sourceId === 'string' && request.sourceId.length <= 200)) ||
      (request.audioChannels !== undefined && request.audioChannels !== 1 && request.audioChannels !== 2) ||
      (request.systemAudio && (request.camera || request.audioChannels !== 2)) ||
      (request.camera && request.sourceId !== null) ||
      // Without picture: the microphone alone, so no source, no camera and no system audio.
      (request.audioOnly !== undefined && typeof request.audioOnly !== 'boolean') ||
      (request.audioOnly && (request.sourceId !== null || request.camera || request.systemAudio || request.audioChannels !== 1)) ||
      !(request.name == null || (typeof request.name === 'string' && request.name.length <= 200)) ||
      !(request.control == null || (label(request.control.stop) && label(request.control.pause) && label(request.control.resume) &&
        label(request.control.cancel) && label(request.control.starting) &&
        (request.control.source == null || label(request.control.source))))) {
      return { kind: 'error', reason: 'capture' };
    }
    if (current) return { kind: 'error', reason: 'busy' };
    const projectDir = await deps.projectDir();
    if (!projectDir) return { kind: 'error', reason: 'no-project' };
    if (current) return { kind: 'error', reason: 'busy' };
    const staging = path.join(os.tmpdir(), `weftcut-recording-${request.id.replace(/[^A-Za-z0-9-]/g, '_')}.mp4`);
    let files: Staging | undefined;
    try {
      files = { staging, file: request.audioOnly ? null : await fs.promises.open(staging, 'wx', 0o600), audio: null };
      if (request.audioChannels) files.audio = {
        channels: request.audioChannels, file: await fs.promises.open(staging + '.pcm', 'wx', 0o600),
      };
    } catch {
      if (files) {
        await closeStaging(files);
        await removeStaging(files);
      }
      return { kind: 'error', reason: 'file' };
    }
    if (current || owner.isDestroyed()) {
      await closeStaging(files);
      await removeStaging(files);
      return { kind: 'error', reason: 'busy' };
    }
    const recording: Recording = {
      id: request.id, owner, sender: e.sender, projectDir, ...files,
      gone: () => { if (current === recording && !recording.finishing) void discard(recording); },
      grant: request.camera || request.audioOnly ? null : { sourceId: request.sourceId, systemAudio: request.systemAudio === true },
      format: request.audioOnly ? 'mp3' : 'mp4',
      fileName: request.name == null ? null : namedRecordingFileName(request.name, request.audioOnly ? 'mp3' : 'mp4'),
      minimized: request.minimize === true && request.sourceId !== null && request.sourceId.startsWith('screen:'),
      finishing: false,
      control: request.control && controlSupported()
        ? openControl(owner, request.sourceId, {
          stop: request.control.stop, pause: request.control.pause, resume: request.control.resume,
          cancel: request.control.cancel, starting: request.control.starting,
        }, request.control.source ?? null)
        : null,
    };
    current = recording;
    preview = null;
    owner.once('closed', recording.gone);
    e.sender.once('render-process-gone', recording.gone);
    return { kind: 'armed', stopShortcut: shortcuts.start(deps.keybindings?.() ?? {}, wayland(), () => requestStop(recording, 'shortcut')) };
  });

  // The page counts down once the capture is armed; the control shows from the
  // first count, so the recorded screen says when recording begins.
  ipcMain.handle('recording:counting', (e, id: unknown, seconds: unknown): void => {
    const control = mine(e, id)?.control;
    if (!control || control.win.isDestroyed() || control.clock !== null ||
      typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > Math.max(...RECORDING_COUNTDOWNS)) return;
    if (control.countdown === null) control.win.showInactive();
    control.countdown = seconds;
    control.win.webContents.send('recordingControl:countdown', seconds);
  });

  // The page reports its first captured picture; minimizing any earlier would
  // take the dialog away before the capture is known to work.
  ipcMain.handle('recording:started', (e, id: unknown): void => {
    const recording = mine(e, id);
    if (!recording) return;
    if (recording.minimized && !recording.owner.isDestroyed()) recording.owner.minimize();
    const control = recording.control;
    if (control && !control.win.isDestroyed() && control.clock === null) {
      control.clock = startRecordingClock(Date.now());
      control.countdown = null;
      control.win.showInactive();
      control.win.webContents.send('recordingControl:clock', control.clock);
    }
  });

  // The page pauses and resumes; main only keeps the floating control's time in step.
  ipcMain.handle('recording:paused', (e, id: unknown, paused: unknown): void => {
    const control = mine(e, id)?.control;
    if (!control?.clock || control.win.isDestroyed()) return;
    control.clock = setRecordingClockPaused(control.clock, paused === true, Date.now());
    control.win.webContents.send('recordingControl:clock', control.clock);
  });

  ipcMain.handle('recordingControl:state', (e): RecordingControlState | null => {
    const control = controlOf(e)?.control;
    return control
      ? { clock: control.clock, countdown: control.countdown, labels: control.labels, sourceName: control.sourceName, layoutTheme: deps.layoutTheme() }
      : null;
  });
  ipcMain.on('recordingControl:stop', e => {
    const recording = controlOf(e);
    if (recording) requestStop(recording, 'control');
  });
  ipcMain.on('recordingControl:pause', e => {
    const recording = controlOf(e);
    if (recording && !recording.sender.isDestroyed()) recording.sender.send('recording:pause-requested', recording.id);
  });

  ipcMain.handle('recording:append', async (e, id: unknown, data: Uint8Array, audio = false): Promise<void> => {
    const recording = mine(e, id);
    if (!recording || recording.finishing) throw new Error('No such recording');
    const file = audio ? recording.audio?.file : recording.file;
    if (!file) throw new Error(audio ? 'No audio track' : 'No video track');
    await file.writeFile(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  });

  ipcMain.handle('recording:cancel', async (e, id: unknown): Promise<void> => {
    const recording = mine(e, id);
    if (recording && !recording.finishing) await discard(recording);
  });

  ipcMain.handle('recording:finish', async (e, id: unknown): Promise<RecordingFinishReply> => {
    const recording = mine(e, id);
    if (!recording || recording.finishing) return { kind: 'error', reason: 'file', detail: 'No such recording', kept: null };
    recording.finishing = true;
    await release(recording);
    // Without picture, the raw sound is all there is to keep.
    const kept = recording.format === 'mp3' ? recording.staging + '.pcm' : recording.staging;
    const failed = (reason: RecordingError, detail: string): RecordingFinishReply => {
      deps.log(`[recording] finish failed (${reason}): ${detail}; staging file kept at ${kept}`);
      return { kind: 'error', reason, detail, kept };
    };
    // The page discards a recording when its project closes; this holds if it did not.
    if ((await deps.projectDir()) !== recording.projectDir) return failed('no-project', 'The project closed while recording');
    const mediaDir = toNative(recording.projectDir, MEDIA);
    const finished = `${recording.staging}.finished.${recording.format}`;
    try {
      // An MP3 recording always has its sound: begin refuses one without.
      await runFfmpeg(deps, recording.format === 'mp3'
        ? finishAudioArguments(recording.staging + '.pcm', finished, recording.audio!.channels)
        : finishArguments(recording.staging, finished, recording.audio?.channels));
      await fs.promises.mkdir(mediaDir, { recursive: true });
      const taken = new Set((await fs.promises.readdir(mediaDir)).map(foldCase));
      const target = path.join(mediaDir, portableFileName(recording.fileName ?? recordingFileName(deps.now(), recording.format), folded => taken.has(folded)));
      await moveInto(finished, target);
      await removeStaging(recording);
      return { kind: 'file', path: target };
    } catch (error) {
      await fs.promises.rm(finished, { force: true }).catch(() => {});
      return failed('file', String(error instanceof Error ? error.message : error).slice(0, 500));
    }
  });

  app.on('before-quit', () => { if (current && !current.finishing) void discard(current); });
}

/** Renames, or copies then removes when Media/ is on another volume than the temp folder. */
async function moveInto(from: string, to: string): Promise<void> {
  try {
    // Fails rather than replaces: a file under Media/ is never overwritten (ADR 0153).
    await fs.promises.link(from, to);
    await fs.promises.rm(from, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
    await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    await fs.promises.rm(from, { force: true });
  }
}

function runFfmpeg(deps: RecordingDependencies, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(deps.ffmpeg(), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let guarded: number | null = null;
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { if (stderr.length < 4000) stderr += chunk; });
    child.on('spawn', () => {
      if (child.pid === undefined) return;
      try {
        if (deps.guard(child.pid)) guarded = child.pid;
        else deps.log(`[recording] ffmpeg ${child.pid} is not guarded; it outlives an app that dies`);
      } catch (error) {
        deps.log(`[recording] ffmpeg ${child.pid} is not guarded (${String(error).slice(0, 256)})`);
      }
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (guarded !== null) deps.release(guarded);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg ended with ${signal ?? `code ${code}`}: ${stderr.trim().slice(0, 400)}`));
    });
  });
}
