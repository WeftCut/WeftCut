import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScreenRecordingBeginReply, ScreenRecordingFinishReply, ScreenRecordingSourcesReply } from '../shared/screenRecording';

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  windows: [] as any[],
  sources: vi.fn(),
  shortcuts: new Map<string, () => void>(),
  access: 'granted',
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Contents extends EventEmitter {
    mainFrame = {}; send = vi.fn();
    isDestroyed() { return false; }
  }
  class Window extends EventEmitter {
    webContents = new Contents();
    minimize = vi.fn(); restore = vi.fn();
    constructor() { super(); mock.windows.push(this); }
    static fromWebContents(wc: any) { return mock.windows.find(w => w.webContents === wc) ?? null; }
    isDestroyed() { return false; }
    getBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
  }
  return {
    BrowserWindow: Window,
    app: Object.assign(new EventEmitter(), { commandLine: { getSwitchValue: () => 'x11' } }),
    desktopCapturer: { getSources: mock.sources },
    globalShortcut: {
      register: (key: string, fn: () => void) => { mock.shortcuts.set(key, fn); return true; },
      unregister: (key: string) => { mock.shortcuts.delete(key); },
      isRegistered: (key: string) => mock.shortcuts.has(key),
    },
    ipcMain: { handle: (channel: string, fn: any) => mock.handlers.set(channel, fn) },
    screen: {
      getAllDisplays: () => [
        { id: 1, size: { width: 1000, height: 700 }, scaleFactor: 2 },
        { id: 2, size: { width: 800, height: 600 }, scaleFactor: 1 },
      ],
      getDisplayMatching: () => ({ id: 2 }),
    },
    systemPreferences: { getMediaAccessStatus: () => mock.access },
  };
});
vi.mock('./windows', () => ({ userFacingWindows: () => mock.windows }));
import { app, BrowserWindow } from 'electron';
import { finishArguments, registerScreenRecording, screenRecordingFileName } from './screenRecording';

const thumbnail = { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,AA==' };
const listed = () => [
  { id: 'window:7:0', name: 'Notes', display_id: '', thumbnail },
  { id: 'screen:1:0', name: 'Screen 1', display_id: '1', thumbnail },
  { id: 'screen:2:0', name: 'Screen 2', display_id: '2', thumbnail },
];
const event = (win: BrowserWindow) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const invoke = (channel: string, win: BrowserWindow, ...data: unknown[]) => mock.handlers.get(channel)!(event(win), ...data);
const staging = (id: string) => path.join(os.tmpdir(), `weftcut-recording-${id}.mp4`);

let owner: BrowserWindow;
let projectDir: string | null;
let ffmpeg: string;
let capture: (request: { frame: unknown }, callback: (streams: { video?: { id: string } }) => void) => void;
const begin = (id: string, sourceId: string | null = 'screen:2:0', minimize = false): Promise<ScreenRecordingBeginReply> =>
  invoke('screenRecording:begin', owner, { id, sourceId, minimize });
/** What a capture request made from `frame` is handed. */
const request = (frame: unknown): Promise<{ video?: { id: string } }> => new Promise(resolve => capture({ frame }, resolve));

beforeEach(() => {
  mock.windows.length = 0; mock.handlers.clear(); mock.shortcuts.clear(); mock.access = 'granted';
  mock.sources.mockReset().mockResolvedValue(listed());
  app.removeAllListeners();
  owner = new BrowserWindow();
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-project-'));
  ffmpeg = path.join(projectDir, 'no-such-ffmpeg');
  registerScreenRecording({
    session: () => ({ setDisplayMediaRequestHandler: (handler: typeof capture) => { capture = handler; } }) as never,
    projectDir: async () => projectDir,
    ffmpeg: () => ffmpeg,
    guard: () => true, release: () => {}, log: () => {},
    now: () => new Date(2026, 0, 2, 15, 4, 5),
  });
});
const stagingFiles = (): string[] => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('weftcut-recording-'));
afterEach(async () => {
  app.emit('before-quit', {});
  // The quit discards without being awaited; the next test must not open a file it is about to remove.
  await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
});

describe('the recording file', () => {
  it('is named by local time with characters every file system takes', () => {
    expect(screenRecordingFileName(new Date(2026, 0, 2, 15, 4, 5))).toBe('Screen Recording 2026-01-02 15.04.05.mp4');
  });
  it('is finished by copying the encoded video, with the index moved to the front', () => {
    const args = finishArguments('/home/u/in.mp4', '/home/u/out.mp4');
    expect(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2)).toEqual(['-c', 'copy']);
    expect(args[args.indexOf('-movflags') + 1]).toContain('faststart');
    expect(args.indexOf('-i')).toBeLessThan(args.indexOf('-c'));
    expect(args.at(-1)).toBe('/home/u/out.mp4');
  });
});

describe('the source list', () => {
  it('puts displays before windows, the editor\'s display first, each with its pixel size', async () => {
    const reply: ScreenRecordingSourcesReply = await invoke('screenRecording:sources', owner);
    expect(reply.kind).toBe('sources');
    if (reply.kind !== 'sources') return;
    expect(reply.sources.map(s => s.id)).toEqual(['screen:2:0', 'screen:1:0', 'window:7:0']);
    expect(reply.sources[1]).toMatchObject({ kind: 'display', width: 2000, height: 1400 });
    expect(reply.sources[2]).toMatchObject({ kind: 'window', name: 'Notes' });
  });
  it('is refused to a window the user does not own', async () => {
    const other = new BrowserWindow();
    mock.windows.splice(mock.windows.indexOf(other), 1);
    expect(await mock.handlers.get('screenRecording:sources')!(event(other))).toEqual({ kind: 'error', reason: 'capture' });
  });
  it('is refused to a frame inside the editor window', async () => {
    expect(await mock.handlers.get('screenRecording:sources')!({ sender: owner.webContents, senderFrame: {} }))
      .toEqual({ kind: 'error', reason: 'capture' });
  });
});

describe('the display-capture grant', () => {
  it('gives nothing while no recording is armed', async () => {
    expect(await request(owner.webContents.mainFrame)).toEqual({});
  });
  it('gives the armed source to the armed window\'s top frame, once', async () => {
    expect((await begin('one', 'window:7:0')).kind).toBe('armed');
    expect(await request({})).toEqual({});
    expect((await request(owner.webContents.mainFrame)).video?.id).toBe('window:7:0');
    expect(await request(owner.webContents.mainFrame)).toEqual({});
  });
  it('gives nothing when the armed source is gone', async () => {
    await begin('one', 'window:99:0');
    expect(await request(owner.webContents.mainFrame)).toEqual({});
  });
});

describe('a recording', () => {
  it('is refused with no project open, and leaves no staging file', async () => {
    projectDir = null;
    expect(await begin('none')).toEqual({ kind: 'error', reason: 'no-project' });
    expect(fs.existsSync(staging('none'))).toBe(false);
  });
  it('is the only one: a second begin is busy until the first ends', async () => {
    expect((await begin('one')).kind).toBe('armed');
    expect(await begin('two')).toEqual({ kind: 'error', reason: 'busy' });
    await invoke('screenRecording:cancel', owner, 'one');
    expect((await begin('two')).kind).toBe('armed');
  });
  it('minimizes the editor only for a display source, and only once the page has a picture', async () => {
    await begin('one', 'screen:2:0', true);
    expect(owner.minimize).not.toHaveBeenCalled();
    await invoke('screenRecording:started', owner, 'one');
    expect(owner.minimize).toHaveBeenCalledOnce();
    await invoke('screenRecording:cancel', owner, 'one');
    await begin('two', 'window:7:0', true);
    await invoke('screenRecording:started', owner, 'two');
    expect(owner.minimize).toHaveBeenCalledOnce();
  });
  it('writes appended bytes in order and removes them when cancelled', async () => {
    await begin('one');
    await invoke('screenRecording:append', owner, 'one', new Uint8Array([1, 2]));
    await invoke('screenRecording:append', owner, 'one', new Uint8Array([3]));
    expect([...fs.readFileSync(staging('one'))]).toEqual([1, 2, 3]);
    await invoke('screenRecording:cancel', owner, 'one');
    expect(fs.existsSync(staging('one'))).toBe(false);
  });
  it('is discarded when its window closes', async () => {
    await begin('one');
    owner.emit('closed');
    await vi.waitFor(() => expect(fs.existsSync(staging('one'))).toBe(false));
    expect(mock.shortcuts.size).toBe(0);
  });
  it('asks the page to stop on the global shortcut, bringing a minimized editor back', async () => {
    const reply = await begin('one', 'screen:2:0', true);
    expect(reply.kind).toBe('armed');
    if (reply.kind !== 'armed' || !reply.stopShortcut) throw new Error('no stop shortcut');
    mock.shortcuts.get(reply.stopShortcut)!();
    expect(owner.restore).toHaveBeenCalledOnce();
    expect(owner.webContents.send).toHaveBeenCalledWith('screenRecording:stop-requested', 'one');
  });
  it('never lands in another project than the one it started in', async () => {
    await begin('one');
    await invoke('screenRecording:append', owner, 'one', new Uint8Array([1]));
    const started = projectDir!;
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-other-'));
    const reply: ScreenRecordingFinishReply = await invoke('screenRecording:finish', owner, 'one');
    expect(reply).toMatchObject({ kind: 'error', reason: 'no-project' });
    expect(fs.existsSync(path.join(started, 'Media'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'Media'))).toBe(false);
    fs.rmSync(staging('one'));
  });
  it('keeps the staging file and names it when the finish fails', async () => {
    await begin('one');
    await invoke('screenRecording:append', owner, 'one', new Uint8Array([1, 2, 3]));
    const reply: ScreenRecordingFinishReply = await invoke('screenRecording:finish', owner, 'one');
    expect(reply).toMatchObject({ kind: 'error', reason: 'file', kept: staging('one') });
    expect([...fs.readFileSync(staging('one'))]).toEqual([1, 2, 3]);
    expect(fs.existsSync(path.join(projectDir!, 'Media'))).toBe(false);
    fs.rmSync(staging('one'));
  });
});
