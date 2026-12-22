import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordedMs } from '../shared/recording';
import type { RecordingBeginReply, RecordingFinishReply, RecordingSourcesReply } from '../shared/recording';

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  windows: [] as any[],
  internal: new Set<any>(),
  listeners: new Map<string, (...args: any[]) => any>(),
  displays: [
    { id: 1, label: 'Left Panel', size: { width: 1000, height: 700 }, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1000, height: 700 },
      workArea: { x: 0, y: 0, width: 1000, height: 660 } },
    { id: 2, label: '', size: { width: 800, height: 600 }, scaleFactor: 1, bounds: { x: 1000, y: 0, width: 800, height: 600 },
      workArea: { x: 1000, y: 30, width: 800, height: 570 } },
  ],
  sources: vi.fn(),
  shortcuts: new Map<string, () => void>(),
  access: 'granted',
  ask: vi.fn(),
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class Contents extends EventEmitter {
    mainFrame = {}; send = vi.fn();
    isDestroyed() { return false; }
  }
  class Window extends EventEmitter {
    webContents = new Contents();
    minimize = vi.fn(); restore = vi.fn(); setMenu = vi.fn(); setAlwaysOnTop = vi.fn(); setVisibleOnAllWorkspaces = vi.fn();
    loadFile = vi.fn(async () => {}); loadURL = vi.fn(async () => {});
    /** What was done to the window, in order. */
    calls: string[] = [];
    destroyed = false;
    constructor(public options: any = {}) { super(); mock.windows.push(this); }
    static fromWebContents(wc: any) { return mock.windows.find(w => w.webContents === wc) ?? null; }
    isDestroyed() { return this.destroyed; }
    getBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
    setContentProtection(on: boolean) { this.calls.push(`protect:${on}`); }
    showInactive() { this.calls.push('show'); }
    destroy() { this.destroyed = true; this.emit('closed'); }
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
    ipcMain: {
      handle: (channel: string, fn: any) => mock.handlers.set(channel, fn),
      on: (channel: string, fn: any) => mock.listeners.set(channel, fn),
    },
    screen: {
      getAllDisplays: () => mock.displays,
      getDisplayMatching: () => mock.displays[1],
    },
    systemPreferences: { getMediaAccessStatus: () => mock.access, askForMediaAccess: mock.ask },
  };
});
vi.mock('./windows', () => ({
  userFacingWindows: () => mock.windows.filter(w => !mock.internal.has(w)),
  markInternalWindow: (w: unknown) => mock.internal.add(w),
  hardenWindow: () => {},
}));
import { app, BrowserWindow } from 'electron';
import { finishArguments, finishAudioArguments, namedRecordingFileName, numberMonitors, registerRecording, recordingFileName } from './recording';

const listed = () => [
  { id: 'window:7:0', name: 'Notes', display_id: '' },
  { id: 'screen:1:0', name: 'Screen 1', display_id: '1' },
  { id: 'screen:2:0', name: 'Screen 2', display_id: '2' },
];
const event = (win: BrowserWindow) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
const invoke = (channel: string, win: BrowserWindow, ...data: unknown[]) => mock.handlers.get(channel)!(event(win), ...data);
const staging = (id: string) => path.join(os.tmpdir(), `weftcut-recording-${id}.mp4`);

let owner: BrowserWindow;
/** Window handles the system reports as kept out of captures. */
const excludedWindows = new Set<number>();
let projectDir: string | null;
let ffmpeg: string;
let capture: (request: { frame: unknown; audioRequested?: boolean }, callback: (streams: { video?: { id: string }; audio?: string }) => void) => void;
const begin = (id: string, sourceId: string | null = 'screen:2:0', minimize = false, control = false): Promise<RecordingBeginReply> =>
  invoke('recording:begin', owner, { id, sourceId, minimize, control: control ? LABELS : null });
const LABELS = { stop: 'Stop recording', pause: 'Pause recording', resume: 'Resume recording', cancel: 'Cancel', starting: 'Starting' };
/** The floating control's window, if one was made. */
const controlWindow = (): any => mock.windows.find(w => mock.internal.has(w));
const realPlatform = process.platform;
const onPlatform = (platform: NodeJS.Platform): void => { Object.defineProperty(process, 'platform', { value: platform, configurable: true }); };
/** What a capture request made from `frame` is handed. */
const request = (frame: unknown): Promise<{ video?: { id: string } }> => new Promise(resolve => capture({ frame }, resolve));

beforeEach(() => {
  mock.windows.length = 0; mock.internal.clear(); mock.handlers.clear(); mock.listeners.clear(); mock.shortcuts.clear(); mock.access = 'granted';
  mock.ask.mockReset();
  mock.sources.mockReset().mockImplementation(async ({ types }: { types: string[] }) => listed().filter(s => types.includes(s.id.split(':')[0]!)));
  excludedWindows.clear();
  app.removeAllListeners();
  owner = new BrowserWindow();
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-project-'));
  ffmpeg = path.join(projectDir, 'no-such-ffmpeg');
  registerRecording({
    session: () => ({ setDisplayMediaRequestHandler: (handler: typeof capture) => { capture = handler; } }) as never,
    projectDir: async () => projectDir,
    ffmpeg: () => ffmpeg,
    guard: () => true, release: () => {}, log: () => {},
    now: () => new Date(2026, 0, 2, 15, 4, 5),
    layoutTheme: () => '1080p-standard',
    excludedFromCapture: handles => handles.map(handle => excludedWindows.has(handle)),
  });
});
const stagingFiles = (): string[] => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('weftcut-recording-'));
afterEach(async () => {
  onPlatform(realPlatform);
  app.emit('before-quit', {});
  // The quit discards without being awaited; the next test must not open a file it is about to remove.
  await vi.waitFor(() => expect(stagingFiles()).toEqual([]));
});

describe('the recording file', () => {
  it('is named by local time with characters every file system takes', () => {
    expect(recordingFileName(new Date(2026, 0, 2, 15, 4, 5))).toBe('Recording 2026-01-02 15.04.05.mp4');
  });
  it('takes the user\'s name when it holds one, never as a hidden dot file', () => {
    expect(namedRecordingFileName('  Login flow  ')).toBe('Login flow.mp4');
    // A typed extension is not doubled.
    expect(namedRecordingFileName('take 2.MP4')).toBe('take 2.mp4');
    expect(namedRecordingFileName('...notes')).toBe('notes.mp4');
    for (const blank of ['', '   ', '.', '. .', '.mp4']) expect(namedRecordingFileName(blank)).toBeNull();
  });
  it('is an MP3 for a recording without picture, by time or by the user\'s name', () => {
    expect(recordingFileName(new Date(2026, 0, 2, 15, 4, 5), 'mp3')).toBe('Recording 2026-01-02 15.04.05.mp3');
    expect(namedRecordingFileName('Intro take.mp3', 'mp3')).toBe('Intro take.mp3');
    expect(namedRecordingFileName('Intro take', 'mp3')).toBe('Intro take.mp3');
  });
  it('is finished without picture by encoding the raw sound to MP3', () => {
    const args = finishAudioArguments('/home/u/in.pcm', '/home/u/out.mp3', 1);
    expect(args.slice(args.indexOf('-f'), args.indexOf('-f') + 2)).toEqual(['-f', 's16le']);
    expect(args[args.indexOf('-i') + 1]).toBe('/home/u/in.pcm');
    expect(args[args.indexOf('-c:a') + 1]).toBe('libmp3lame');
    expect(args).not.toContain('-map');
    expect(args.slice(-3)).toEqual(['-f', 'mp3', '/home/u/out.mp3']);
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
  it('asks for undetermined macOS access once on opening, independently for each input', async () => {
    onPlatform('darwin');
    mock.access = 'not-determined';
    mock.ask.mockImplementation(async kind => kind === 'camera');
    expect(mock.ask).not.toHaveBeenCalled();
    const open = () => invoke('recording:permissions', owner);
    const [first, second] = await Promise.all([open(), open()]);
    expect(first).toEqual({ microphone: false, camera: true });
    expect(second).toEqual(first);
    mock.access = 'denied';
    expect(await open()).toEqual({ microphone: false, camera: false });
    await begin('silent');
    expect(mock.ask.mock.calls).toEqual([['microphone'], ['camera']]);
  });
  it('does not request device access for a subframe', async () => {
    onPlatform('darwin');
    mock.access = 'not-determined';
    await expect(mock.handlers.get('recording:permissions')!({ ...event(owner), senderFrame: {} })).rejects.toThrow();
    expect(mock.ask).not.toHaveBeenCalled();
  });
  it('puts displays before windows, the editor\'s display first', async () => {
    const reply: RecordingSourcesReply = await invoke('recording:sources', owner);
    expect(reply.kind).toBe('sources');
    if (reply.kind !== 'sources') return;
    expect(reply.sources.map(s => s.id)).toEqual(['screen:2:0', 'screen:1:0', 'window:7:0']);
    expect(reply.sources[1]).toMatchObject({ kind: 'display' });
    // No pixel size: a scaled desktop rounds it (1920 at 110 % reads 1921), and Settings → Recording owns the size.
    expect(reply.sources[1]).not.toHaveProperty('width');
    expect(reply.sources[2]).toMatchObject({ kind: 'window', name: 'Notes' });
  });
  it('numbers each display by where its monitor stands, with the monitor\'s own name where it has one', async () => {
    const reply: RecordingSourcesReply = await invoke('recording:sources', owner);
    if (reply.kind !== 'sources') throw new Error(reply.kind);
    const display = (id: string) => reply.sources.find(s => s.id === id)!;
    expect(display('screen:1:0')).toMatchObject({ monitor: 1, label: 'Left Panel' });
    expect(display('screen:2:0')).toMatchObject({ monitor: 2 });
    // An empty system name is no name.
    expect(display('screen:2:0').label).toBeUndefined();
    expect(display('window:7:0').monitor).toBeUndefined();
  });
  // A thumbnail request captures every window, and one that cannot be captured holds the whole list.
  it('asks for names only: no source is captured to be listed', async () => {
    await invoke('recording:sources', owner);
    expect(mock.sources).toHaveBeenCalledWith({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    expect(mock.sources).toHaveBeenCalledWith({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
  });
  it('leaves out a window that keeps itself out of captures, so it can be neither previewed nor picked', async () => {
    onPlatform('win32');
    excludedWindows.add(7);
    const reply: RecordingSourcesReply = await invoke('recording:sources', owner);
    expect(reply.kind === 'sources' && reply.sources.map(s => s.id)).toEqual(['screen:2:0', 'screen:1:0']);
    expect(await invoke('recording:preview', owner, 'window:7:0')).toBe(false);
  });
  // macOS says "denied" before it was ever asked; only the request brings its prompt.
  it('is asked for on macOS even while access reads as denied, and a refusal names the permission', async () => {
    onPlatform('darwin');
    mock.access = 'denied';
    mock.sources.mockRejectedValue(new Error('Failed to get sources.'));
    expect(await invoke('recording:sources', owner)).toEqual({ kind: 'error', reason: 'permission' });
    expect(mock.sources).toHaveBeenCalled();
    // The same failure with access granted is not a permission problem.
    mock.access = 'granted';
    expect(await invoke('recording:sources', owner)).toEqual({ kind: 'error', reason: 'capture' });
  });
  it('is refused to a window the user does not own', async () => {
    const other = new BrowserWindow();
    mock.windows.splice(mock.windows.indexOf(other), 1);
    expect(await mock.handlers.get('recording:sources')!(event(other))).toEqual({ kind: 'error', reason: 'capture' });
  });
  it('is refused to a frame inside the editor window', async () => {
    expect(await mock.handlers.get('recording:sources')!({ sender: owner.webContents, senderFrame: {} }))
      .toEqual({ kind: 'error', reason: 'capture' });
  });
});

describe('monitor numbers', () => {
  const displays = [
    { id: 10, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
    { id: 11, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 12, bounds: { x: 0, y: 1080, width: 1920, height: 1080 } },
  ];
  it('run left to right, then top to bottom, whatever order the capturer lists them in', () => {
    const numbers = numberMonitors([
      { id: 'screen:a', display_id: '10' }, { id: 'screen:b', display_id: '12' }, { id: 'screen:c', display_id: '11' },
    ], displays);
    expect([...numbers].map(([id, { monitor }]) => [id, monitor])).toEqual(
      expect.arrayContaining([['screen:c', 1], ['screen:b', 2], ['screen:a', 3]]));
    expect(numbers.get('screen:a')!.display?.id).toBe(10);
  });
  it('follow the capturer\'s order when a display source matches no monitor', () => {
    const numbers = numberMonitors([{ id: 'screen:a', display_id: '10' }, { id: 'screen:b', display_id: '' }], displays);
    expect(numbers.get('screen:a')).toMatchObject({ monitor: 1, allMonitors: false });
    expect(numbers.get('screen:b')).toMatchObject({ monitor: 2, display: undefined });
  });
  it('are not given to a lone source that shows every monitor of a several-monitor desktop', () => {
    expect(numberMonitors([{ id: 'screen:-1', display_id: '' }], displays).get('screen:-1'))
      .toEqual({ display: undefined, monitor: null, allMonitors: true });
  });
  it('give a one-monitor system its Monitor 1, matched or not', () => {
    expect(numberMonitors([{ id: 'screen:0', display_id: '' }], [displays[0]!]).get('screen:0'))
      .toEqual({ display: displays[0], monitor: 1, allMonitors: false });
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
  it('gives the prompt\'s preview its one listed source, once', async () => {
    await invoke('recording:sources', owner);
    expect(await invoke('recording:preview', owner, 'window:7:0')).toBe(true);
    expect(await request({})).toEqual({});
    expect((await request(owner.webContents.mainFrame)).video?.id).toBe('window:7:0');
    expect(await request(owner.webContents.mainFrame)).toEqual({});
  });
  // A list asked for both kinds can come back with nothing at all (X11 with no window to list).
  it('finds a granted display among displays alone, whatever the window list holds', async () => {
    await invoke('recording:sources', owner);
    expect(await invoke('recording:preview', owner, 'screen:1:0')).toBe(true);
    mock.sources.mockClear().mockImplementation(async ({ types }: { types: string[] }) =>
      types.includes('window') ? [] : listed().filter(s => s.id.startsWith('screen:')));
    expect((await request(owner.webContents.mainFrame)).video?.id).toBe('screen:1:0');
    expect(mock.sources).toHaveBeenCalledWith({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    expect(mock.sources).not.toHaveBeenCalledWith(expect.objectContaining({ types: expect.arrayContaining(['window']) }));
  });
  it('previews only a source of the list the window was given', async () => {
    // Nothing was listed yet.
    expect(await invoke('recording:preview', owner, 'window:7:0')).toBe(false);
    await invoke('recording:sources', owner);
    expect(await invoke('recording:preview', owner, 'window:99:0')).toBe(false);
    expect(await invoke('recording:preview', owner, 7)).toBe(false);
    expect(await request(owner.webContents.mainFrame)).toEqual({});
  });
  it('previews for no window but the user\'s own, and not while a recording runs', async () => {
    await invoke('recording:sources', owner);
    const other = new BrowserWindow();
    mock.windows.splice(mock.windows.indexOf(other), 1);
    expect(await mock.handlers.get('recording:preview')!(event(other), 'window:7:0')).toBe(false);
    await begin('one');
    expect(await invoke('recording:preview', owner, 'window:7:0')).toBe(false);
  });
  it('drops an unused preview when a recording is armed: the next request is the recording\'s', async () => {
    await invoke('recording:sources', owner);
    await invoke('recording:preview', owner, 'window:7:0');
    await begin('one', 'screen:2:0');
    expect((await request(owner.webContents.mainFrame)).video?.id).toBe('screen:2:0');
    expect(await request(owner.webContents.mainFrame)).toEqual({});
  });
});

describe('a recording', () => {
  it('never grants a display capture for a camera and discards both files on cancel', async () => {
    const id = 'camera';
    expect(await invoke('recording:begin', owner, { id, camera: true, sourceId: null, audioChannels: 1 })).toMatchObject({ kind: 'armed' });
    expect(await request(owner.webContents.mainFrame)).toEqual({});
    await invoke('recording:append', owner, id, new Uint8Array([1]));
    await invoke('recording:append', owner, id, new Uint8Array([2, 3]), true);
    expect([...fs.readFileSync(staging(id))]).toEqual([1]);
    expect([...fs.readFileSync(staging(id) + '.pcm')]).toEqual([2, 3]);
    await invoke('recording:cancel', owner, id);
    expect(stagingFiles()).toEqual([]);
  });
  it('only grants loopback to an explicit recording, never the live preview or a second request', async () => {
    const sourceId = 'screen:1:0';
    const audio = () => new Promise(resolve => capture({ frame: owner.webContents.mainFrame, audioRequested: true }, resolve));
    await invoke('recording:sources', owner);
    await invoke('recording:preview', owner, sourceId);
    expect(await audio()).not.toHaveProperty('audio');
    await invoke('recording:begin', owner, { id: 'sound', sourceId, audioChannels: 2, systemAudio: true });
    expect(await audio()).toMatchObject({ audio: 'loopback', video: { id: sourceId } });
    expect(await audio()).toEqual({});
  });
  it('without picture grants no capture at all and keeps only the sound', async () => {
    const id = 'voice';
    expect(await invoke('recording:begin', owner, { id, audioOnly: true, sourceId: null, audioChannels: 1 })).toMatchObject({ kind: 'armed' });
    expect(await new Promise(resolve => capture({ frame: owner.webContents.mainFrame, audioRequested: true }, resolve))).toEqual({});
    await expect(invoke('recording:append', owner, id, new Uint8Array([1]))).rejects.toThrow('No video track');
    await invoke('recording:append', owner, id, new Uint8Array([2, 3]), true);
    expect(fs.existsSync(staging(id))).toBe(false);
    expect([...fs.readFileSync(staging(id) + '.pcm')]).toEqual([2, 3]);
    await invoke('recording:cancel', owner, id);
    expect(stagingFiles()).toEqual([]);
  });
  it('without picture is the microphone alone: a source, a camera or system audio is refused', async () => {
    const refused = { kind: 'error', reason: 'capture' };
    const voice = { id: 'voice', audioOnly: true, sourceId: null, audioChannels: 1 };
    expect(await invoke('recording:begin', owner, { ...voice, sourceId: 'screen:1:0' })).toEqual(refused);
    expect(await invoke('recording:begin', owner, { ...voice, camera: true })).toEqual(refused);
    expect(await invoke('recording:begin', owner, { ...voice, systemAudio: true, audioChannels: 2 })).toEqual(refused);
    expect(await invoke('recording:begin', owner, { ...voice, audioChannels: undefined })).toEqual(refused);
    expect(await invoke('recording:begin', owner, { ...voice, audioOnly: 'yes' })).toEqual(refused);
    expect(stagingFiles()).toEqual([]);
  });
  it('without picture keeps its raw sound and names it when the finish fails', async () => {
    await invoke('recording:begin', owner, { id: 'voice', audioOnly: true, sourceId: null, audioChannels: 1 });
    await invoke('recording:append', owner, 'voice', new Uint8Array([1, 2]), true);
    const reply: RecordingFinishReply = await invoke('recording:finish', owner, 'voice');
    expect(reply).toMatchObject({ kind: 'error', reason: 'file', kept: staging('voice') + '.pcm' });
    expect([...fs.readFileSync(staging('voice') + '.pcm')]).toEqual([1, 2]);
    fs.rmSync(staging('voice') + '.pcm');
  });
  it('is refused with no project open, and leaves no staging file', async () => {
    projectDir = null;
    expect(await begin('none')).toEqual({ kind: 'error', reason: 'no-project' });
    expect(fs.existsSync(staging('none'))).toBe(false);
  });
  it('is the only one: a second begin is busy until the first ends', async () => {
    expect((await begin('one')).kind).toBe('armed');
    expect(await begin('two')).toEqual({ kind: 'error', reason: 'busy' });
    await invoke('recording:cancel', owner, 'one');
    expect((await begin('two')).kind).toBe('armed');
  });
  it('minimizes the editor only for a display source, and only once the page has a picture', async () => {
    await begin('one', 'screen:2:0', true);
    expect(owner.minimize).not.toHaveBeenCalled();
    await invoke('recording:started', owner, 'one');
    expect(owner.minimize).toHaveBeenCalledOnce();
    await invoke('recording:cancel', owner, 'one');
    await begin('two', 'window:7:0', true);
    await invoke('recording:started', owner, 'two');
    expect(owner.minimize).toHaveBeenCalledOnce();
  });
  it('writes appended bytes in order and removes them when cancelled', async () => {
    await begin('one');
    await invoke('recording:append', owner, 'one', new Uint8Array([1, 2]));
    await invoke('recording:append', owner, 'one', new Uint8Array([3]));
    expect([...fs.readFileSync(staging('one'))]).toEqual([1, 2, 3]);
    await invoke('recording:cancel', owner, 'one');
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
    expect(owner.webContents.send).toHaveBeenCalledWith('recording:stop-requested', 'one', 'shortcut');
  });
  it('never lands in another project than the one it started in', async () => {
    await begin('one');
    await invoke('recording:append', owner, 'one', new Uint8Array([1]));
    const started = projectDir!;
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recording-other-'));
    const reply: RecordingFinishReply = await invoke('recording:finish', owner, 'one');
    expect(reply).toMatchObject({ kind: 'error', reason: 'no-project' });
    expect(fs.existsSync(path.join(started, 'Media'))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'Media'))).toBe(false);
    fs.rmSync(staging('one'));
  });
  it('keeps the staging file and names it when the finish fails', async () => {
    await begin('one');
    await invoke('recording:append', owner, 'one', new Uint8Array([1, 2, 3]));
    const reply: RecordingFinishReply = await invoke('recording:finish', owner, 'one');
    expect(reply).toMatchObject({ kind: 'error', reason: 'file', kept: staging('one') });
    expect([...fs.readFileSync(staging('one'))]).toEqual([1, 2, 3]);
    expect(fs.existsSync(path.join(projectDir!, 'Media'))).toBe(false);
    fs.rmSync(staging('one'));
  });
});

describe('the floating control', () => {
  beforeEach(() => onPlatform('win32'));

  it('is kept out of the picture before it is ever shown, and shown once the page has a picture', async () => {
    await begin('a', 'screen:2:0', false, true);
    const win = controlWindow();
    expect(win.options.show).toBe(false);
    expect(win.calls).toEqual(['protect:true']);
    await invoke('recording:started', owner, 'a');
    expect(win.calls).toEqual(['protect:true', 'show']);
  });
  it('shows the countdown from its first second, then the recorded time once the recording starts', async () => {
    await begin('a', 'screen:2:0', false, true);
    const win = controlWindow();
    await invoke('recording:counting', owner, 'a', 3);
    expect(win.calls).toEqual(['protect:true', 'show']);
    await invoke('recording:counting', owner, 'a', 2);
    expect(win.webContents.send.mock.calls).toEqual([['recordingControl:countdown', 3], ['recordingControl:countdown', 2]]);
    expect(await invoke('recordingControl:state', win)).toMatchObject({ clock: null, countdown: 2 });
    await invoke('recording:started', owner, 'a');
    const state = await invoke('recordingControl:state', win);
    expect(state.countdown).toBeNull();
    expect(win.webContents.send).toHaveBeenLastCalledWith('recordingControl:clock', state.clock);
    // A late count changes nothing once the recording runs.
    await invoke('recording:counting', owner, 'a', 1);
    expect((await invoke('recordingControl:state', win)).countdown).toBeNull();
  });
  it('takes a count only from its recording\'s page, and only a whole number of seconds it offers', async () => {
    await begin('a', 'screen:2:0', false, true);
    const win = controlWindow();
    for (const seconds of [0, 2.5, 60, '3']) await invoke('recording:counting', owner, 'a', seconds);
    await invoke('recording:counting', owner, 'b', 3);
    await invoke('recording:counting', win, 'a', 3);
    expect(win.calls).toEqual(['protect:true']);
    expect(win.webContents.send).not.toHaveBeenCalled();
  });
  it('refuses a recording whose control comes without its countdown labels', async () => {
    const { cancel: _cancel, ...older } = LABELS;
    const reply = await invoke('recording:begin', owner, { id: 'a', sourceId: 'screen:2:0', minimize: false, control: older });
    expect(reply).toEqual({ kind: 'error', reason: 'capture' });
  });
  it('never takes focus from the recorded application', async () => {
    await begin('a', 'screen:2:0', false, true);
    expect(controlWindow().options.focusable).toBe(false);
  });
  it('sits at the bottom centre of the recorded display\'s work area', async () => {
    await invoke('recording:sources', owner);
    await begin('a', 'screen:1:0', false, true);
    const { x, y, width, height } = controlWindow().options;
    const area = mock.displays[0]!.workArea;
    expect(x + width / 2).toBe(area.x + area.width / 2);
    expect(y + height).toBeLessThan(area.y + area.height);
    expect(y).toBeGreaterThan(area.y + area.height / 2);
  });
  it('sits on the editor\'s display for a window recording', async () => {
    await invoke('recording:sources', owner);
    await begin('a', 'window:7:0', false, true);
    const { x, width } = controlWindow().options;
    const area = mock.displays[1]!.workArea;
    expect(x + width / 2).toBe(area.x + area.width / 2);
  });
  it('names the source as the prompt listed it', async () => {
    await invoke('recording:sources', owner);
    await begin('a', 'window:7:0', false, true);
    expect((await invoke('recordingControl:state', controlWindow())).sourceName).toBe('Notes');
  });
  it('names a display as the prompt showed it, not by the capturer\'s name', async () => {
    await invoke('recording:sources', owner);
    await invoke('recording:begin', owner, { id: 'a', sourceId: 'screen:1:0', minimize: false, control: { ...LABELS, source: 'Monitor 1' } });
    expect((await invoke('recordingControl:state', controlWindow())).sourceName).toBe('Monitor 1');
  });
  it('refuses a source name too long for a label', async () => {
    await invoke('recording:sources', owner);
    const reply = await invoke('recording:begin', owner, { id: 'a', sourceId: 'screen:1:0', minimize: false, control: { ...LABELS, source: 'x'.repeat(101) } });
    expect(reply).toEqual({ kind: 'error', reason: 'capture' });
  });
  it('tells its own page the state, and no other window', async () => {
    await begin('a', 'screen:2:0', false, true);
    const win = controlWindow();
    expect(await invoke('recordingControl:state', win)).toEqual({ clock: null, countdown: null, labels: LABELS, sourceName: null, layoutTheme: '1080p-standard' });
    expect(await invoke('recordingControl:state', owner)).toBeNull();
    expect(await mock.handlers.get('recordingControl:state')!({ sender: win.webContents, senderFrame: {} })).toBeNull();
    await invoke('recording:started', owner, 'a');
    const state = await invoke('recordingControl:state', win);
    expect(state.clock.pausedAt).toBeNull();
    expect(win.webContents.send).toHaveBeenCalledWith('recordingControl:clock', state.clock);
  });
  it('asks the page to pause or resume, leaving a minimized editor where it is', async () => {
    await begin('a', 'screen:2:0', true, true);
    await invoke('recording:started', owner, 'a');
    const pause = mock.listeners.get('recordingControl:pause')!;
    pause(event(owner));
    expect(owner.webContents.send).not.toHaveBeenCalled();
    pause(event(controlWindow()));
    expect(owner.webContents.send).toHaveBeenCalledWith('recording:pause-requested', 'a');
    expect(owner.restore).not.toHaveBeenCalled();
  });
  it('follows the page\'s pause and resume, and keeps the paused time out of its clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await begin('a', 'screen:2:0', false, true);
      const win = controlWindow();
      await invoke('recording:started', owner, 'a');
      const clock = async () => (await invoke('recordingControl:state', win)).clock;
      vi.advanceTimersByTime(5_000);
      await invoke('recording:paused', owner, 'a', true);
      vi.advanceTimersByTime(60_000);
      expect(recordedMs(await clock(), Date.now())).toBe(5_000);
      expect(win.webContents.send).toHaveBeenLastCalledWith('recordingControl:clock', await clock());
      await invoke('recording:paused', owner, 'a', false);
      vi.advanceTimersByTime(2_000);
      expect(recordedMs(await clock(), Date.now())).toBe(7_000);
      // Another recording's id changes nothing.
      await invoke('recording:paused', owner, 'b', true);
      expect((await clock()).pausedAt).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it('asks the page to stop, as the shortcut does, and only from its own page', async () => {
    await begin('a', 'screen:2:0', true, true);
    await invoke('recording:started', owner, 'a');
    const stop = mock.listeners.get('recordingControl:stop')!;
    stop(event(owner));
    expect(owner.webContents.send).not.toHaveBeenCalled();
    stop(event(controlWindow()));
    expect(owner.restore).toHaveBeenCalledTimes(1);
    expect(owner.webContents.send).toHaveBeenCalledWith('recording:stop-requested', 'a', 'control');
  });
  it('cannot start or own a recording', async () => {
    await begin('a', 'screen:2:0', false, true);
    const reply = await invoke('recording:begin', controlWindow(), { id: 'b', sourceId: 'screen:2:0', minimize: false, control: null });
    expect(reply).toEqual({ kind: 'error', reason: 'capture' });
  });
  it('goes away with its recording', async () => {
    await begin('a', 'screen:2:0', false, true);
    const win = controlWindow();
    await invoke('recording:cancel', owner, 'a');
    expect(win.isDestroyed()).toBe(true);
  });
  it('is not made when the recording does not ask for it', async () => {
    await begin('a');
    expect(controlWindow()).toBeUndefined();
  });
  // Nothing keeps a window out of a Linux recording, so it would be in the picture.
  it('is not made on Linux', async () => {
    onPlatform('linux');
    await begin('a', 'screen:2:0', false, true);
    expect(controlWindow()).toBeUndefined();
  });
  it('leaves the recording running when its window is lost', async () => {
    await begin('a', 'screen:2:0', false, true);
    controlWindow().webContents.emit('render-process-gone');
    expect(controlWindow().isDestroyed()).toBe(true);
    await invoke('recording:append', owner, 'a', new Uint8Array([1]));
    expect(fs.readFileSync(staging('a'))).toEqual(Buffer.from([1]));
  });
});
