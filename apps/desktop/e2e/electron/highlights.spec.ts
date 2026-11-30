import { test, expect, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, rootSummary, driveExport, tmpDir, waitForHook } from './helpers/driver';
import { highlightsReference } from '../../src/renderer/render/effects/filters/highlightsReference';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const ffmpegPlatform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux'];
const ffmpeg = fileURLToPath(new URL(`../../resources/ffmpeg/${ffmpegPlatform}/ffmpeg${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

async function layer(page: Page, id: string) {
  const s = await rootSummary<any>(page);
  return s.tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === id);
}

async function sample(page: Page, x: number, y: number) {
  return page.evaluate(async ({ x, y }) => {
    const hook = (window as any).__weftcutTest;
    hook.weftcutSeekUs(0);
    return hook.weftcutSampleComposite(x, y);
  }, { x, y });
}

/** The 8-bit level the CPU reference gives a grey `level` at `amount`. */
const expectedGrey = (level: number, amount: number) => highlightsReference([level / 255, level / 255, level / 255, 1], amount)[0]! * 255;
/** Preview against the reference, in 8-bit levels, where the curve moves the
 *  tone: two 8-bit quantisations (the effect's output and the readback), half a
 *  level each, plus the shader's float arithmetic against the reference's
 *  double, rounded up. */
const PREVIEW_LEVELS = 2;
/** Below the curve's pivot the shader returns its input untouched, so only the
 *  readback rounds. */
const PROTECTED_LEVELS = 1;

function exportedPixel(video: string, x: number, y: number) {
  const rgb = execFileSync(ffmpeg, ['-v', 'error', '-i', video, '-vf', `crop=2:2:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  return [...rgb.subarray(0, 3)];
}

test('highlights: picker, MCP, both directions, protected shadows, undo, save/reopen and native export', async () => {
  test.skip(process.env.WEFTCUT_E2E_NO_EXPORT === '1', 'Preview pixel readback and native export require a real GPU; verified locally');
  test.setTimeout(120_000);
  const parent = tmpDir('weftcut-highlights-');
  const png = new PNG({ width: 512, height: 128 });
  const greys = [64, 102, 204, 255];
  for (let y = 0; y < 128; y++) for (let x = 0; x < 512; x++) {
    const i = (y * 512 + x) * 4, value = greys[Math.floor(x / 128)]!;
    png.data[i] = value; png.data[i + 1] = value; png.data[i + 2] = value; png.data[i + 3] = 255;
  }
  const image = path.join(parent, 'tone-chart.png');
  fs.writeFileSync(image, PNG.sync.write(png));
  const { app, page } = await launchApp();
  let client: Client | undefined;
  try {
    await newProject(page, { parentFolder: parent, name: 'Highlights test', canvas: { width: 512, height: 128, fpsNum: 30, fpsDen: 1 } });
    const placed = await importAndPlaceMedia(page, { mediaAbsPath: image });
    await waitForHook(page, 'revealLayer');
    await page.evaluate(id => (window as any).__weftcutTest.revealLayer({ layerId: id }), placed.layerId);
    await page.locator('.weft-dock-tab[data-panel-kind="effect"]').click();
    await page.getByTestId('effect-add').click();
    await page.getByTestId('effect-pick-highlights').click();
    await expect.poll(async () => (await layer(page, placed.layerId)).effects.length).toBe(1);
    await expect(page.getByText('Amount', { exact: true })).toBeVisible();
    const effectId = (await layer(page, placed.layerId)).effects[0].id;
    const info = await page.evaluate(() => (window as any).api.mcp.getInfo());
    client = new Client({ name: 'highlights-test', version: '1' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }));
    const addTool = (await client.listTools()).tools.find(t => t.name === 'add_effect')!;
    expect(JSON.stringify(addTool.inputSchema)).toContain('highlights');
    const result = await client.callTool({ name: 'update_effect', arguments: { layer_id: placed.layerId, effect_id: effectId, patch: { params: { amount: -40 } } } });
    expect(result.isError).not.toBe(true);
    await waitForHook(page, 'weftcutSampleComposite');
    // The hook is installed before the preview registers its bridge, and until
    // then it throws, which `expect.poll` does not retry.
    await page.waitForFunction(() => {
      try { (window as any).__weftcutTest.weftcutSeekUs(0); return true; } catch { return false; }
    });
    const lowerMid = expectedGrey(204, -40);
    await expect.poll(async () => Math.abs((await sample(page, 320, 64)).r - lowerMid), { timeout: 20_000 }).toBeLessThanOrEqual(PREVIEW_LEVELS);
    expect((await sample(page, 64, 64)).r).toBeCloseTo(64, 0);
    // 102 sits below the curve's pivot: protected, unchanged by the reference.
    expect(Math.abs((await sample(page, 192, 64)).r - expectedGrey(102, -40))).toBeLessThanOrEqual(PROTECTED_LEVELS);
    expect((await sample(page, 448, 64)).r).toBeCloseTo(255, 0);
    const lowered = await sample(page, 320, 64);
    const raised = await client.callTool({ name: 'update_effect', arguments: { layer_id: placed.layerId, effect_id: effectId, patch: { params: { amount: 40 } } } });
    expect(raised.isError).not.toBe(true);
    const raiseMid = expectedGrey(204, 40);
    await expect.poll(async () => Math.abs((await sample(page, 320, 64)).r - raiseMid)).toBeLessThanOrEqual(PREVIEW_LEVELS);
    expect((await sample(page, 64, 64)).r).toBeCloseTo(64, 0);
    expect((await sample(page, 448, 64)).r).toBeCloseTo(255, 0);
    const restored = await client.callTool({ name: 'update_effect', arguments: { layer_id: placed.layerId, effect_id: effectId, patch: { params: { amount: -40 } } } });
    expect(restored.isError).not.toBe(true);
    await invokeCmd(page, 'project_undo');
    await expect.poll(async () => (await layer(page, placed.layerId)).effects[0].params.amount).toEqual({ mode: 'Static', value: 40 });
    await invokeCmd(page, 'project_redo');
    await expect.poll(async () => (await layer(page, placed.layerId)).effects[0].params.amount).toEqual({ mode: 'Static', value: -40 });
    await invokeCmd(page, 'project_save');
    await invokeCmd(page, 'project_open', { path: path.join(parent, 'Highlights test') });
    expect((await layer(page, placed.layerId)).effects[0].params.amount).toEqual({ mode: 'Static', value: -40 });
    const video = path.join(parent, 'highlights.mp4');
    const exported = await driveExport(page, { outputAbsPath: video, settings: { encoderEngine: 'native', hwAccel: 'software', includeAudio: false, audio: { include: false } }, range: { startUs: 0, endUs: 1_000_000 } }, { hook: 'exportTimeline', timeout: 90_000 });
    expect(exported.done.ok, exported.done.error).toBe(true);
    expect(Math.abs(exportedPixel(video, 320, 64)[0]! - lowered.r)).toBeLessThanOrEqual(4);
    expect(Math.abs(exportedPixel(video, 64, 64)[0]! - 64)).toBeLessThanOrEqual(3);
    const tenBitVideo = path.join(parent, 'highlights-10bit.mov');
    const tenBit = await driveExport(page, { outputAbsPath: tenBitVideo, settings: { codec: 'prores', proresProfile: '422', encoderEngine: 'native', hwAccel: 'software', audio: { include: false } }, range: { startUs: 0, endUs: 1_000_000 } }, { hook: 'exportTimeline', timeout: 90_000 });
    expect(tenBit.done.ok, tenBit.done.error).toBe(true);
    const ffprobe = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    const probe = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt', '-of', 'json', tenBitVideo], { encoding: 'utf8' }));
    expect(probe.streams[0].pix_fmt).toBe('yuv422p10le');
    expect(Math.abs(exportedPixel(tenBitVideo, 320, 64)[0]! - lowered.r)).toBeLessThanOrEqual(4);
    console.log('HIGHLIGHTS_PREVIEW_EXPORT', JSON.stringify({ preview: lowered.r, export: exportedPixel(video, 320, 64)[0], shadow: exportedPixel(video, 64, 64)[0] }));
  } finally { await client?.close(); await app.close(); }
});
