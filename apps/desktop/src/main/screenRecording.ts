// Main's side of screen recording: the source list, the one display-capture
// grant, the staging file and its finish into the project's Media/ folder.
// Encoding runs in the editor window (renderer/screenRecording).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, screen, systemPreferences } from 'electron';
import type { IpcMainInvokeEvent, Session, WebContents } from 'electron';
import { userFacingWindows } from './windows';
import { foldCase, MEDIA, portableFileName } from '../shared/projectPath';
import { toNative } from './state/projectPathNative';
import {
  SCREEN_RECORDING_STOP_SHORTCUT,
  type ScreenRecordingBegin,
  type ScreenRecordingBeginReply,
  type ScreenRecordingError,
  type ScreenRecordingFinishReply,
  type ScreenRecordingSource,
  type ScreenRecordingSourcesReply,
} from '../shared/screenRecording';

export interface ScreenRecordingDependencies {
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
}

interface Recording {
  id: string;
  owner: BrowserWindow;
  sender: WebContents;
  /** The source the next capture request of `sender` may have; null once used. */
  grant: { sourceId: string | null } | null;
  /** The project the recording was started in; it goes there or nowhere. */
  projectDir: string;
  staging: string;
  file: fs.promises.FileHandle;
  minimized: boolean;
  finishing: boolean;
}

/** Thumbnails in the source list; the picture itself is never read here. */
const THUMBNAIL = { width: 320, height: 180 };
/** macOS answers a source request only after the user decides its permission prompt. */
const SOURCES_TIMEOUT_MS = 8000;

function wayland(): boolean {
  if (process.platform !== 'linux') return false;
  const ozone = app.commandLine.getSwitchValue('ozone-platform');
  return ozone === 'wayland' || (ozone !== 'x11' && (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'));
}

/** `Screen Recording 2026-01-02 15.04.05.mp4`: sorts by time and is portable on every file system. */
export function screenRecordingFileName(at: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `Screen Recording ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ` +
    `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}.mp4`;
}

/** Stream copy into a plain MP4 with its index first; must stay the remux of `quick_proxy.rs` `run_remux`. */
export function finishArguments(staging: string, output: string): string[] {
  return ['-y', '-hide_banner', '-nostats', '-loglevel', 'error', '-i', staging,
    '-map', '0:v:0', '-c', 'copy', '-movflags', '+faststart+write_colr', '-f', 'mp4', output];
}

export function registerScreenRecording(deps: ScreenRecordingDependencies): void {
  let current: Recording | null = null;

  const owned = (e: IpcMainInvokeEvent): BrowserWindow | null => {
    const owner = BrowserWindow.fromWebContents(e.sender);
    return e.senderFrame === e.sender.mainFrame && owner && userFacingWindows().includes(owner) ? owner : null;
  };
  const mine = (e: IpcMainInvokeEvent, id: unknown): Recording | null =>
    current && current.id === id && current.sender === e.sender && e.senderFrame === e.sender.mainFrame ? current : null;

  const listSources = async (types: Array<'screen' | 'window'>, thumbnails: boolean): Promise<Electron.DesktopCapturerSource[]> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        desktopCapturer.getSources({ types, thumbnailSize: thumbnails ? THUMBNAIL : { width: 0, height: 0 } }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('source list timed out')), SOURCES_TIMEOUT_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // The editor's session grants display capture to nothing but the recording
  // main has armed: the armed window's top frame, once, for the armed source.
  deps.session().setDisplayMediaRequestHandler((request, callback) => {
    const recording = current;
    const grant = recording?.grant;
    if (!recording || !grant || recording.sender.isDestroyed() || request.frame !== recording.sender.mainFrame) {
      callback({});
      return;
    }
    recording.grant = null;
    void (async () => {
      try {
        const sources = await listSources(['screen', 'window'], false);
        // Under Wayland the system dialog has already picked: one source comes back.
        const source = grant.sourceId === null ? sources[0] : sources.find(s => s.id === grant.sourceId);
        callback(source ? { video: source } : {});
      } catch (error) {
        deps.log(`[screen-recording] capture request failed: ${String(error).slice(0, 256)}`);
        callback({});
      }
    })();
  });

  const stopShortcut = (recording: Recording): string | null => {
    try {
      const ok = globalShortcut.register(SCREEN_RECORDING_STOP_SHORTCUT, () => {
        if (current === recording && !recording.sender.isDestroyed()) {
          if (recording.minimized && !recording.owner.isDestroyed()) recording.owner.restore();
          recording.sender.send('screenRecording:stop-requested', recording.id);
        }
      });
      return ok ? SCREEN_RECORDING_STOP_SHORTCUT : null;
    } catch {
      return null;
    }
  };

  /** Ends `recording` on main's side; the staging file stays for the caller to keep or remove. */
  const release = async (recording: Recording): Promise<void> => {
    if (current === recording) current = null;
    if (globalShortcut.isRegistered(SCREEN_RECORDING_STOP_SHORTCUT)) globalShortcut.unregister(SCREEN_RECORDING_STOP_SHORTCUT);
    await recording.file.close().catch(() => {});
  };
  const discard = async (recording: Recording): Promise<void> => {
    await release(recording);
    await fs.promises.rm(recording.staging, { force: true }).catch(() => {});
  };

  ipcMain.handle('screenRecording:sources', async (e): Promise<ScreenRecordingSourcesReply> => {
    const owner = owned(e);
    if (!owner) return { kind: 'error', reason: 'capture' };
    if (wayland()) return { kind: 'system-picker' };
    if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'denied') {
      return { kind: 'error', reason: 'permission' };
    }
    let listed: Electron.DesktopCapturerSource[];
    try {
      listed = await listSources(['screen', 'window'], true);
    } catch {
      // macOS holds the answer while its permission prompt is open.
      return { kind: 'error', reason: process.platform === 'darwin' ? 'permission' : 'capture' };
    }
    const displays = screen.getAllDisplays();
    const here = screen.getDisplayMatching(owner.getBounds()).id;
    const sources: ScreenRecordingSource[] = [];
    for (const source of listed) {
      const thumbnail = source.thumbnail.isEmpty() ? '' : source.thumbnail.toDataURL();
      if (source.id.startsWith('screen:')) {
        const display = displays.find(d => String(d.id) === source.display_id) ?? (displays.length === 1 ? displays[0] : undefined);
        sources.push({
          id: source.id, kind: 'display', name: source.name, thumbnail,
          ...(display ? {
            width: Math.round(display.size.width * display.scaleFactor),
            height: Math.round(display.size.height * display.scaleFactor),
            current: display.id === here,
          } : {}),
        });
      } else {
        sources.push({ id: source.id, kind: 'window', name: source.name, thumbnail });
      }
    }
    // The display the editor is on leads; windows follow the displays.
    sources.sort((a, b) => Number(b.kind === 'display') - Number(a.kind === 'display') || Number(!!b.current) - Number(!!a.current));
    return { kind: 'sources', sources };
  });

  ipcMain.handle('screenRecording:begin', async (e, request: ScreenRecordingBegin): Promise<ScreenRecordingBeginReply> => {
    const owner = owned(e);
    if (!owner || !request || typeof request.id !== 'string' || !request.id || request.id.length > 100 ||
      !(request.sourceId === null || (typeof request.sourceId === 'string' && request.sourceId.length <= 200))) {
      return { kind: 'error', reason: 'capture' };
    }
    if (current) return { kind: 'error', reason: 'busy' };
    const projectDir = await deps.projectDir();
    if (!projectDir) return { kind: 'error', reason: 'no-project' };
    if (current) return { kind: 'error', reason: 'busy' };
    const staging = path.join(os.tmpdir(), `weftcut-recording-${request.id.replace(/[^A-Za-z0-9-]/g, '_')}.mp4`);
    let file: fs.promises.FileHandle;
    try {
      file = await fs.promises.open(staging, 'w');
    } catch {
      return { kind: 'error', reason: 'file' };
    }
    if (current) {
      await file.close().catch(() => {});
      return { kind: 'error', reason: 'busy' };
    }
    const recording: Recording = {
      id: request.id, owner, sender: e.sender, grant: { sourceId: request.sourceId }, projectDir, staging, file,
      minimized: request.minimize === true && request.sourceId !== null && request.sourceId.startsWith('screen:'),
      finishing: false,
    };
    current = recording;
    const gone = (): void => { if (current === recording && !recording.finishing) void discard(recording); };
    owner.once('closed', gone);
    e.sender.once('render-process-gone', gone);
    return { kind: 'armed', stopShortcut: stopShortcut(recording) };
  });

  // The page reports its first captured picture; minimizing any earlier would
  // take the dialog away before the capture is known to work.
  ipcMain.handle('screenRecording:started', (e, id: unknown): void => {
    const recording = mine(e, id);
    if (recording?.minimized && !recording.owner.isDestroyed()) recording.owner.minimize();
  });

  ipcMain.handle('screenRecording:append', async (e, id: unknown, data: Uint8Array): Promise<void> => {
    const recording = mine(e, id);
    if (!recording || recording.finishing) throw new Error('No such recording');
    await recording.file.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  });

  ipcMain.handle('screenRecording:cancel', async (e, id: unknown): Promise<void> => {
    const recording = mine(e, id);
    if (recording && !recording.finishing) await discard(recording);
  });

  ipcMain.handle('screenRecording:finish', async (e, id: unknown): Promise<ScreenRecordingFinishReply> => {
    const recording = mine(e, id);
    if (!recording || recording.finishing) return { kind: 'error', reason: 'file', detail: 'No such recording', kept: null };
    recording.finishing = true;
    await release(recording);
    const failed = (reason: ScreenRecordingError, detail: string): ScreenRecordingFinishReply => {
      deps.log(`[screen-recording] finish failed (${reason}): ${detail}; staging file kept at ${recording.staging}`);
      return { kind: 'error', reason, detail, kept: recording.staging };
    };
    // The page discards a recording when its project closes; this holds if it did not.
    if ((await deps.projectDir()) !== recording.projectDir) return failed('no-project', 'The project closed while recording');
    const mediaDir = toNative(recording.projectDir, MEDIA);
    const finished = `${recording.staging}.finished.mp4`;
    try {
      await runFfmpeg(deps, finishArguments(recording.staging, finished));
      await fs.promises.mkdir(mediaDir, { recursive: true });
      const taken = new Set((await fs.promises.readdir(mediaDir)).map(foldCase));
      const target = path.join(mediaDir, portableFileName(screenRecordingFileName(deps.now()), folded => taken.has(folded)));
      await moveInto(finished, target);
      await fs.promises.rm(recording.staging, { force: true }).catch(() => {});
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

function runFfmpeg(deps: ScreenRecordingDependencies, args: string[]): Promise<void> {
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
        else deps.log(`[screen-recording] ffmpeg ${child.pid} is not guarded; it outlives an app that dies`);
      } catch (error) {
        deps.log(`[screen-recording] ffmpeg ${child.pid} is not guarded (${String(error).slice(0, 256)})`);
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
