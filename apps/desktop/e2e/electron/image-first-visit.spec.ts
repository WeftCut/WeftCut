import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { importAndPlaceMedia, invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver';

/// An image's first visit in the preview: its file is read before the playhead
/// reaches it (`Compositor.prewarmUpcomingImages`), and a cut onto one still
/// loading keeps the last picture instead of the black canvas beneath it
/// (`CompositionNode.imageHoldDeadline`). Both used to show black frames on the
/// first play only, until the image had loaded once.

const IMAGE = 'first-visit.png';
const CUT_US = 3_000_000;

interface Sample { r: number; g: number; b: number; a: number }
const sample = (page: Page) => page.evaluate(() => (window as any).__weftcutTest.weftcutSampleComposite(320, 180)) as Promise<Sample>;
const isRed = (p: Sample) => p.r > 200 && p.g < 40 && p.b < 40;
const isGreen = (p: Sample) => p.g > 200 && p.r < 40 && p.b < 40;
const seek = (page: Page, us: number) => page.evaluate(us => (window as any).__weftcutTest.weftcutSeekUs(us), us);
const playheadUs = (page: Page) => page.evaluate(() => (window as any).__weftcutTest.getPlayheadUs()) as Promise<number>;

/// Red until the cut, then a green image on a track of its own, in a project
/// whose preview is up at the start.
async function redThenImage(page: Page, prefix: string): Promise<void> {
  const folder = tmpDir(prefix);
  await newProject(page, { parentFolder: folder, name: 'First visit',
    canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } });
  await waitForHook(page, 'weftcutSampleComposite');
  await invokeCmd<string>(page, 'add_color_layer', { tStartUs: 0, durationUs: CUT_US, color: { r: 255, g: 0, b: 0, a: 255 } });
  const png = await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 64; c.height = 64;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#00ff00'; ctx.fillRect(0, 0, 64, 64);
    return c.toDataURL().split(',')[1]!;
  });
  const file = path.join(folder, IMAGE);
  writeFileSync(file, Buffer.from(png, 'base64'));
  const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: file, tStartUs: CUT_US });
  await invokeCmd(page, 'update_layer_params', { layerId, patch: { kind: 'ImageOverlay', x: 320, y: 180, scale_x: 12, scale_y: 12 } });
  await expect.poll(async () => {
    try { await seek(page, 0); return isRed(await sample(page)); } catch { return false; }
  }, { timeout: 15_000 }).toBe(true);
}

/// Record every read of the image, holding each until `__imageRelease()`
/// when `gated`. The preview reads images with `fetch`.
async function watchImageReads(page: Page, gated: boolean): Promise<void> {
  await page.evaluate(({ name, gated }) => {
    const w = window as any;
    w.__imageReads = [] as string[];
    w.__imageGate = gated ? new Promise<void>(resolve => { w.__imageRelease = resolve; }) : Promise.resolve();
    const original = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (decodeURIComponent(url).includes(name)) { w.__imageReads.push(url); await w.__imageGate; }
      return original(input, init);
    };
  }, { name: IMAGE, gated });
}

test('an image starts loading before the playhead reaches it', async () => {
  test.setTimeout(120_000);
  const { app, page } = await launchApp();
  try {
    await redThenImage(page, 'weftcut-image-prewarm-');
    await watchImageReads(page, false);
    // Paused on the red picture, a second before the cut.
    await seek(page, CUT_US - 1_000_000);
    await expect.poll(() => page.evaluate(() => ((window as any).__imageReads as string[]).length),
      { message: 'the image was read ahead of the cut', timeout: 15_000 }).toBeGreaterThan(0);
    expect(await playheadUs(page)).toBeLessThan(CUT_US);
  } finally { await app.close(); }
});

test('playing onto an image that is still loading keeps the last picture, then shows the image', async () => {
  test.setTimeout(120_000);
  const { app, page } = await launchApp();
  try {
    await redThenImage(page, 'weftcut-image-hold-');
    await watchImageReads(page, true);
    await seek(page, CUT_US - 500_000);
    await page.evaluate(() => (window as any).__weftcutTest.transportPlay());
    // Across the cut with the read held: the red picture, never the canvas.
    // The window stays well inside the hold (`IMAGE_LOAD_HOLD_MS`).
    const seen: string[] = [];
    await expect.poll(async () => {
      const p = await sample(page);
      seen.push(isRed(p) ? 'red' : isGreen(p) ? 'green' : `other ${p.r},${p.g},${p.b},${p.a}`);
      return playheadUs(page);
    }, { message: 'the playhead crossed the cut', timeout: 30_000, intervals: [0] }).toBeGreaterThan(CUT_US + 300_000);
    expect(await page.evaluate(() => ((window as any).__imageReads as string[]).length),
      'the image read is the one held').toBeGreaterThan(0);
    await page.evaluate(() => (window as any).__imageRelease());
    expect(seen.filter(s => s.startsWith('other')), `samples across the cut: ${seen.join(' | ')}`).toEqual([]);
    await expect.poll(async () => isGreen(await sample(page)), { timeout: 15_000 }).toBe(true);
  } finally { await app.close(); }
});
