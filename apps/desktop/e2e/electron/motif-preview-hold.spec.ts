import { test, expect, type Page } from '@playwright/test';
import { invokeCmd, launchApp, newProject, tmpDir, waitForHook } from './helpers/driver';
import { createMotif } from './helpers/motif';

/// A paused seek onto a Motif that has nothing to show yet keeps the last
/// picture, as a first visit to a video clip does, rather than presenting the
/// black canvas beneath it (`CompositionNode` §canPresentClipsAt,
/// `MotifPlaybackCursor.holdDeadline`).

const PINK_MOTIF = `<!doctype html><html><body style="margin:0;background:transparent">
  <canvas id="c" width="640" height="360"></canvas><script>
  motif.define({frame(){ const c=document.getElementById('c').getContext('2d');
    c.fillStyle='#e02080'; c.fillRect(0,0,640,360); }});
  </script></body></html>`;

interface Sample { r: number; g: number; b: number; a: number }
const sample = (page: Page) => page.evaluate(() => (window as any).__weftcutTest.weftcutSampleComposite(320, 180)) as Promise<Sample>;
const isRed = (p: Sample) => p.r > 200 && p.g < 40 && p.b < 40;
const isPink = (p: Sample) => p.r > 180 && p.g < 80 && p.b > 90;
const seek = (page: Page, us: number) => page.evaluate(us => (window as any).__weftcutTest.weftcutSeekUs(us), us);

test('a seek onto a Motif with no frame yet keeps the last picture, then shows the Motif', async () => {
  test.setTimeout(120_000);
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-motif-hold-'), name: 'Hold',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } });
    // Nothing may capture the Motif before the seek reaches it.
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: false } });
    await waitForHook(page, 'weftcutSampleComposite');
    await invokeCmd<string>(page, 'add_color_layer', { tStartUs: 0, durationUs: 3_000_000, color: { r: 255, g: 0, b: 0, a: 255 } });
    const motifId = await createMotif(page, {
      name: 'Hold pink', version: 1, size: [640, 360], default_duration_s: 2, props_schema: {},
    }, PINK_MOTIF);
    // Alone on its track, past the lookahead window from the red picture.
    await invokeCmd<string>(page, 'add_motif', { motifId, tStartUs: 3_000_000, tEndUs: 5_000_000 });
    // The preview mounts once the composition has a layer.
    await expect.poll(async () => {
      try { await seek(page, 1_000_000); return isRed(await sample(page)); } catch { return false; }
    }, { timeout: 15_000 }).toBe(true);

    await seek(page, 3_200_000);
    // Inside the hold, which outlasts this window many times over
    // (`MOTIF_DEADLINES.previewHoldMs`): the red picture or the Motif, never
    // the empty canvas.
    const seen: string[] = [];
    const started = Date.now();
    while (Date.now() - started < 300) {
      const p = await sample(page);
      seen.push(isRed(p) ? 'red' : isPink(p) ? 'pink' : `other ${p.r},${p.g},${p.b},${p.a}`);
    }
    expect(seen.filter(s => s.startsWith('other')), `samples after the seek: ${seen.join(' | ')}`).toEqual([]);
    await expect.poll(async () => isPink(await sample(page)), { timeout: 15_000 }).toBe(true);
  } finally { await app.close(); }
});

test('a Motif left before its frame landed holds again when the playhead returns', async () => {
  test.setTimeout(120_000);
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir('weftcut-motif-hold-return-'), name: 'Hold return',
      canvas: { width: 640, height: 360, fpsNum: 30, fpsDen: 1 } });
    await invokeCmd(page, 'app_settings_set', { patch: { prebake_motifs: false } });
    await waitForHook(page, 'weftcutSampleComposite');
    await invokeCmd<string>(page, 'add_color_layer', { tStartUs: 0, durationUs: 3_000_000, color: { r: 255, g: 0, b: 0, a: 255 } });
    // Main holds every preview capture until released, so no frame of the
    // Motif can land while the playhead moves, however fast the host is.
    await app.evaluate(({ ipcMain }) => {
      const g = globalThis as any;
      g.__holdCaptures = 0;
      g.__holdGate = new Promise<void>(resolve => { g.__holdRelease = resolve; });
      const capture = ipcMain._invokeHandlers.get('motif:capture')!;
      ipcMain._invokeHandlers.set('motif:capture', async (event, ...args) => {
        g.__holdCaptures++;
        await g.__holdGate;
        return capture(event, ...args);
      });
    });
    const motifId = await createMotif(page, {
      name: 'Hold return', version: 1, size: [640, 360], default_duration_s: 5, props_schema: {},
    }, PINK_MOTIF);
    await invokeCmd<string>(page, 'add_motif', { motifId, tStartUs: 3_000_000, tEndUs: 8_000_000 });
    await expect.poll(async () => {
      try { await seek(page, 1_000_000); return isRed(await sample(page)); } catch { return false; }
    }, { timeout: 15_000 }).toBe(true);

    // A visit that asks for a frame and gets none, then back to red, then onto
    // an earlier frame of the same Motif, still without a frame. That a hold
    // starts again on the return is MotifSprite.test.ts's, in fake time; here
    // the canvas is watched across the same moves.
    await seek(page, 6_500_000);
    await expect.poll(() => app.evaluate(() => (globalThis as any).__holdCaptures as number),
      { message: 'the visit asked main for a frame' }).toBeGreaterThan(0);
    await seek(page, 1_000_000);
    await expect.poll(async () => isRed(await sample(page))).toBe(true);
    await seek(page, 3_300_000);
    // Inside the return's hold (`MOTIF_DEADLINES.previewHoldMs`), which this
    // window and the release after it stay well within.
    const seen: string[] = [];
    const started = Date.now();
    while (Date.now() - started < 400) {
      const p = await sample(page);
      seen.push(isRed(p) ? 'red' : isPink(p) ? 'pink' : `other ${p.r},${p.g},${p.b},${p.a}`);
    }
    await app.evaluate(() => (globalThis as any).__holdRelease());
    expect(seen.filter(s => s.startsWith('other')), `samples after the return: ${seen.join(' | ')}`).toEqual([]);
    await expect.poll(async () => isPink(await sample(page)), { timeout: 15_000 }).toBe(true);
  } finally { await app.close(); }
});
