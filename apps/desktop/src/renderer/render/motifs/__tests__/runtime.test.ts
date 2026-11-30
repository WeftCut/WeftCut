import { describe, it, expect, vi } from "vitest";
import { createMotifRuntime, MOTIF_RUNTIME_SOURCE } from "../runtime";
import { runInNewContext } from 'node:vm';
import { CAPTURE_HOST_FILE, decodeFrameMarker, FRAME_MARKER_PIXELS, FRAME_MARKER_READ_PIXELS, frameMarkerRows } from "../../../../shared/motifs/frameMarker";
import { MOTIF_DEADLINES } from "../../../../shared/motifs/tuning";

/// A Motif page's runtime; `status` is the HTTP status its document came with.
function pageRuntime(status = 200) {
  const workers: Array<EventTarget & { terminate: ReturnType<typeof vi.fn> }> = [];
  class Worker extends EventTarget {
    terminate = vi.fn();
    constructor(public url: string) { super(); workers.push(this); }
  }
  // The page's FontFaceSet, as the faces in it.
  const faces = new Set<FontFace>();
  class FontFace {
    load = vi.fn();
    constructor(public family: string, public source: string, public descriptors: Record<string, string>) {}
  }
  const document = { fonts: { ready: Promise.resolve(), add: (f: FontFace) => faces.add(f), delete: (f: FontFace) => faces.delete(f) }, getAnimations: () => [], body: {} };
  const window: any = { Worker, SharedWorker: Worker, FontFace, document, addEventListener: vi.fn(),
    requestAnimationFrame: (cb: () => void) => queueMicrotask(cb),
    performance: { getEntriesByType: (type: string) => type === 'navigation' ? [{ responseStatus: status }] : [] } };
  runInNewContext(MOTIF_RUNTIME_SOURCE, { window, document, console });
  return { window, workers, faces };
}

describe('Motif setup decoder workers', () => {
  it('awaits setup, retires its workers before frame, and rebuilds only on props changes', async () => {
    const { window, workers } = pageRuntime();
    let ready!: () => void;
    const setup = vi.fn(async () => {
      new window.Worker('blob:decoder');
      await new Promise<void>(resolve => { ready = resolve; });
    });
    const frame = vi.fn();
    window.motif.define({ setup, frame });
    const first = window.__motifRender(0, {}, {});
    expect(frame).not.toHaveBeenCalled();
    ready(); await first;
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    await window.__motifRender(1, {}, {});
    await window.__motifRender(0, {}, {});
    expect(setup).toHaveBeenCalledOnce();
    expect(() => new window.Worker('blob:late')).toThrow(/setup/);
    const changed = window.__motifRender(0, { scale: 2 }, {});
    ready(); await changed;
    expect(setup).toHaveBeenCalledTimes(2);
    expect(workers[1]!.terminate).toHaveBeenCalledOnce();
  });

  it('a worker load error rejects a waiting setup and retires all workers', async () => {
    const { window, workers } = pageRuntime();
    window.motif.define({ setup: () => { new window.Worker('./missing.js'); return new Promise(() => {}); } });
    const failure = expect(window.__motifRender(0, {}, {})).rejects.toThrow(/decoder worker.*missing.js/i);
    workers[0]!.dispatchEvent(new Event('error'));
    await failure;
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
  });

  it('rejects an oversized decoder pool and cleans up the workers it already created', async () => {
    const { window, workers } = pageRuntime();
    window.motif.define({ setup() { for (let i = 0; i < 9; i++) new window.Worker('blob:decoder'); } });
    await expect(window.__motifSetup({}, {})).rejects.toThrow(/at most 8/);
    expect(workers).toHaveLength(8);
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('a throwing setup releases its workers and cannot start workers from frame', async () => {
    const { window, workers } = pageRuntime();
    window.motif.define({ setup() { new window.Worker('blob:decoder'); throw new Error('bad model'); } });
    await expect(window.__motifRender(0, {}, {})).rejects.toThrow('bad model');
    expect(workers[0]!.terminate).toHaveBeenCalledOnce();
    window.motif.define({ frame() { new window.Worker('blob:animation'); } });
    await expect(window.__motifRender(0, {}, {})).rejects.toThrow(/setup/);
    expect(() => new window.SharedWorker('./persistent.js')).toThrow(/SharedWorker/);
  });
});

describe('Motif font faces', () => {
  const anton = (url: string, weight = '400') => ({ family: 'Anton', weight, style: 'normal', url });

  it('registers the served faces under their family before setup, and sets up again when only the faces change', async () => {
    const { window, faces } = pageRuntime();
    const seen: string[][] = [];
    const setup = vi.fn(() => { seen.push([...faces].map((f: any) => `${f.family} ${f.descriptors.weight} ${f.source}`)); });
    window.motif.define({ setup });
    await window.__motifRender(0, { font_title: "'Anton'" }, { fonts: [anton('motif://m/.fonts/a.ttf')] });
    await window.__motifRender(1, { font_title: "'Anton'" }, { fonts: [anton('motif://m/.fonts/a.ttf')] });
    expect(setup).toHaveBeenCalledOnce();
    expect(seen[0]).toEqual(['Anton 400 url("motif://m/.fonts/a.ttf")']);

    // Another file behind the same descriptor replaces the face; nothing else changed.
    await window.__motifRender(1, { font_title: "'Anton'" }, { fonts: [anton('motif://m/.fonts/b.ttf'), anton('motif://m/.fonts/c.ttf', '700')] });
    expect(setup).toHaveBeenCalledTimes(2);
    expect(seen[1]).toEqual(['Anton 400 url("motif://m/.fonts/b.ttf")', 'Anton 700 url("motif://m/.fonts/c.ttf")']);
    // Chromium fetches a face when text draws with it; the runtime never loads one.
    for (const face of faces) expect((face as any).load).not.toHaveBeenCalled();
  });

  it('keeps the first of two faces with one descriptor, as resolveFace does', async () => {
    const { window, faces } = pageRuntime();
    window.motif.define({ setup: vi.fn() });
    await window.__motifRender(0, {}, { fonts: [anton('motif://m/.fonts/project.ttf'), anton('motif://m/.fonts/system.ttf')] });
    expect([...faces].map((f: any) => f.source)).toEqual(['url("motif://m/.fonts/project.ttf")']);
  });
});

/// The capture host shell: a top frame at CAPTURE_HOST_FILE framing a Motif
/// page that already runs the runtime in its own role, fitted to a picture
/// `width` pixels wide.
/// The Motif page the host shell's frame was sent to.
const MOTIF_PAGE = 'motif://countdown/index.html?v=1';

function hostRuntime(pathname = '/' + CAPTURE_HOST_FILE, width = 640, status = 200) {
  const motif = pageRuntime(status).window;
  motif.document.readyState = 'complete';
  motif.location = { href: MOTIF_PAGE };
  // A canvas records its fills by their place in the marker run, row after row.
  const el = (tag?: string) => {
    const node: any = { style: {} as Record<string, string>, children: [] as any[], appendChild(c: unknown) { this.children.push(c); } };
    if (tag === 'canvas') {
      node.run = [] as string[];
      node.getContext = () => ({ fillStyle: '', fillRect(x: number, y: number) { node.run[y * node.width + x] = this.fillStyle; } });
    }
    return node;
  };
  const body = el();
  const frame: any = { contentWindow: motif, src: MOTIF_PAGE, style: {} as Record<string, string> };
  const document = { readyState: 'complete', body, createElement: el, querySelector: () => frame };
  // The host's rendering steps run when the test says so.
  const rafs: Array<() => void> = [];
  const window: any = { document, location: { pathname, hostname: 'countdown' }, addEventListener: vi.fn(),
    requestAnimationFrame: (cb: () => void) => rafs.push(cb), setTimeout, clearTimeout };
  const renderStep = () => { for (const cb of rafs.splice(0)) cb(); };
  window.top = window;
  runInNewContext(MOTIF_RUNTIME_SOURCE, { window, document, location: window.location, console });
  window.__motifShellFit?.(width, 360, frameMarkerRows(width));
  const markerRow = () => {
    const pixels = body.children[0]?.children ?? [];
    const rgba = new Uint8Array(FRAME_MARKER_PIXELS * 4);
    pixels.forEach((px: { style: { background: string } }, i: number) => rgba.set(px.style.background === '#fff' ? [255, 255, 255, 255] : [0, 0, 0, 255], i * 4));
    return pixels.length ? decodeFrameMarker(rgba) : null;
  };
  /// The id's low byte as the witness canvas painted it after the id, or null
  /// before any.
  const witness = () => {
    const run: string[] | undefined = body.children[1]?.run;
    return run?.length
      ? run.slice(FRAME_MARKER_PIXELS, FRAME_MARKER_READ_PIXELS).reduce((byte, c) => (byte << 1) | (c === '#fff' ? 1 : 0), 0)
      : null;
  };
  return { window, motif, markerRow, witness, renderStep, frame, body };
}

describe('capture host shell', () => {
  it('forwards a frame to the Motif and marks its id only once the frame has run', async () => {
    const { window, motif, markerRow, witness, renderStep } = hostRuntime();
    let release!: () => void;
    const frame = vi.fn();
    motif.motif.define({ setup: () => new Promise<void>(resolve => { release = resolve; }), frame });
    const rendered = window.__motifRender(0.5, { a: 1 }, { frameId: 41 });
    await Promise.resolve();
    expect(markerRow()).toBeNull();
    expect(witness()).toBeNull();
    release()
    await vi.waitFor(() => expect(markerRow()).toBe(41));
    expect(witness()).toBe(41);
    expect(frame).toHaveBeenCalledWith(0.5, expect.anything());
    renderStep(); await rendered;
    const next = window.__motifRender(1, { a: 1 }, { frameId: 42 });
    await vi.waitFor(() => expect(markerRow()).toBe(42));
    expect(witness()).toBe(42);
    renderStep(); await next;
    const third = window.__motifRender(1, { a: 1 }, { frameId: 0x1ff });
    await vi.waitFor(() => expect(markerRow()).toBe(0x1ff));
    expect(witness()).toBe(0xff); // the id's low byte
    renderStep(); await third;
  });

  it('sizes the Motif to the picture and wraps the marker below a narrow one', async () => {
    const { window, motif, markerRow, witness, renderStep, frame, body } = hostRuntime(undefined, 32);
    motif.motif.define({ frame() {} });
    expect(frame.style).toMatchObject({ width: '32px', height: '360px' });
    const rendered = window.__motifRender(0, {}, { frameId: 0x1234 });
    await vi.waitFor(() => expect(markerRow()).toBe(0x1234));
    expect(witness()).toBe(0x34);
    const [marker, canvas] = body.children;
    expect(marker.style.cssText).toContain('top:360px;width:32px;height:2px;');
    expect(marker.style.cssText).toContain('flex-wrap:wrap');
    expect(canvas).toMatchObject({ width: 32, height: 2 });
    renderStep(); await rendered;
    // A resize lays the rows out again before the next mark.
    window.__motifShellFit(640, 48, 1);
    const next = window.__motifRender(0, {}, { frameId: 0x1235 });
    await vi.waitFor(() => expect(markerRow()).toBe(0x1235));
    expect(witness()).toBe(0x35);
    expect(canvas).toMatchObject({ width: 640, height: 1 });
    expect(frame.style).toMatchObject({ width: '640px', height: '48px' });
    renderStep(); await next;
  });

  it('returns only after the rendering step that commits the frame, or a bounded wait', async () => {
    // Before the host is built: it hands the shell these timers.
    vi.useFakeTimers();
    try {
      const { window, motif, renderStep } = hostRuntime();
      motif.motif.define({ frame() {} });
      const step = MOTIF_DEADLINES.renderStepMs;
      let done = false;
      const rendered = window.__motifRender(0, {}, { frameId: 7 }).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(step - 1);
      expect(done).toBe(false);
      renderStep();
      // The task after the rendering step, not the deadline still 1 ms away.
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true);
      await rendered;
      // No rendering step at all: the render still returns, at the deadline.
      done = false;
      const bounded = window.__motifRender(0, {}, { frameId: 8 }).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(step - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      await bounded;
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads the page main names into its frame only when asked, after the runtime is in place', async () => {
    const { window } = hostRuntime();
    const frame: any = { src: '', listeners: [] as Array<() => void>,
      addEventListener(_type: string, cb: () => void) { this.listeners.push(cb); } };
    window.document.querySelector = () => frame;
    const loaded = window.__motifShellLoad(MOTIF_PAGE);
    expect(frame.src).toBe(MOTIF_PAGE);
    frame.listeners.forEach((cb: () => void) => cb());
    await expect(loaded).resolves.toBe(true);
    window.document.querySelector = () => null;
    await expect(window.__motifShellLoad(MOTIF_PAGE)).rejects.toThrow(/no Motif frame/);
  });

  it('is not ready while its frame still holds an earlier version\'s document', () => {
    const { window, frame, motif } = hostRuntime();
    expect(window.__motifHostReady('countdown')).toBe('ready');
    // Sent to another version: the old document, complete, is still there.
    frame.src = 'motif://countdown/index.html?v=2';
    expect(window.__motifHostReady('countdown')).toBe('loading');
    motif.location.href = frame.src;
    expect(window.__motifHostReady('countdown')).toBe('ready');
  });

  it('is ready only for its own Motif, and leaves other top pages in the Motif role', () => {
    const { window } = hostRuntime();
    expect(window.__motifHostReady('countdown')).toBe('ready');
    expect(window.__motifHostReady('other')).toBe('loading');
    expect(hostRuntime('/index.html').window.__motifHostReady).toBeUndefined();
  });

  it('a frame holding an error body, which runs the runtime but no Motif, is not ready', () => {
    const { window } = hostRuntime('/' + CAPTURE_HOST_FILE, 640, 404);
    expect(window.__motifHostReady('countdown')).toBe('unserved 404');
  });

  it('a throwing Motif frame rejects without marking', async () => {
    const { window, motif, markerRow } = hostRuntime();
    motif.motif.define({ frame() { throw new Error('bad frame'); } });
    await expect(window.__motifRender(0, {}, { frameId: 1 })).rejects.toThrow('bad frame');
    expect(markerRow()).toBeNull();
  });
});

describe("motif runtime seek", () => {
  it("freezes rAF until seek flushes it, at the virtual clock", () => {
    const rt = createMotifRuntime();
    const seen: number[] = [];
    rt.global.requestAnimationFrame((t: number) => seen.push(t));
    expect(seen).toEqual([]);            // not auto-run
    rt.seek(500);
    expect(seen).toEqual([500]);          // flushed at virtual clock
    expect(rt.global.performance.now()).toBe(500);
  });
  it("re-seeking the same t is idempotent for time reads", () => {
    const rt = createMotifRuntime();
    rt.seek(500); rt.seek(1000); rt.seek(500);
    expect(rt.global.performance.now()).toBe(500);
    expect(rt.global.Date.now()).toBe(rt.epoch + 500);
  });
  it("Date answers the virtual clock with no arguments and stays the real Date with them, installed on the page's own global", () => {
    // A page's global is the object the runtime replaces Date on, as in a capture host.
    const page = runInNewContext(`
      var rt = (${createMotifRuntime.toString()})(globalThis);
      rt.seek(2500);
      ({
        now: new Date().getTime(), nowFn: Date.now(), called: typeof Date(),
        given: new Date(2020, 0, 2).getFullYear(), parsed: Date.parse("2020-01-02T00:00:00Z"),
        utc: Date.UTC(2020, 0, 2), isDate: new Date() instanceof Date, epoch: rt.epoch,
      })
    `);
    expect(page.now).toBe(page.epoch + 2500);
    expect(page.nowFn).toBe(page.epoch + 2500);
    expect(page.called).toBe("string");
    expect(page.given).toBe(2020);
    expect(page.parsed).toBe(Date.UTC(2020, 0, 2));
    expect(page.utc).toBe(Date.UTC(2020, 0, 2));
    expect(page.isDate).toBe(true);
  });
  it("setInterval/setTimeout are neutralized", () => {
    const rt = createMotifRuntime();
    const spy = vi.fn();
    rt.global.setInterval(spy, 1); rt.global.setTimeout(spy, 1);
    rt.seek(5000);
    expect(spy).not.toHaveBeenCalled();
  });
});
