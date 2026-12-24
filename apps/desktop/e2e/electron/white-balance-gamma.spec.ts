import { test, expect, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launchApp, newProject, importAndPlaceMedia, invokeCmd, rootSummary, driveExport, tmpDir, waitForHook } from './helpers/driver';
import { gammaReference } from '../../src/renderer/render/effects/filters/gammaReference';
import { temperatureGains, tintGains } from '../../src/renderer/render/effects/filters/whiteBalance';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const ffmpegPlatform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux'];
const ffmpeg = fileURLToPath(new URL(`../../resources/ffmpeg/${ffmpegPlatform}/ffmpeg${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

type Kind = 'gamma' | 'temperature' | 'tint';
type Rgb = [number, number, number];
type Amounts = Record<Kind, number>;
const KINDS: readonly Kind[] = ['gamma', 'temperature', 'tint'];
const NEUTRAL: Amounts = { gamma: 0, temperature: 0, tint: 0 };

/** The chart's four grey columns, 128 px each: black, a shadow, mid grey, white. */
const GREYS = [0, 64, 128, 255] as const;
const column = (level: (typeof GREYS)[number]) => GREYS.indexOf(level) * 128 + 64;

/** Preview against the reference, in 8-bit levels, with `passes` effects
 *  moving the colour: half a level for each 8-bit quantisation (each of those
 *  effects' output, and the readback; an effect at 0 passes its input through),
 *  plus a level for the shaders' float arithmetic against the references' double. */
const previewLevels = (passes: number) => Math.ceil(0.5 * (passes + 1)) + 1;
/** Two channels are told apart when they differ by more than both their errors. */
const APART = 2 * previewLevels(1);
/** Export against preview: the 8-bit YUV round trip and the encoder, as the
 *  highlights spec allows. */
const EXPORT_LEVELS = 4;

/** The 8-bit colour the chain (gamma, then temperature, then tint, the order
 *  the picker appends them) gives a grey `level`, from the CPU references. */
function expected(level: number, a: Amounts): Rgb {
  const v = level / 255;
  const graded = gammaReference([v, v, v, 1], a.gamma);
  const temperature = [1, 1, 1], tint = [1, 1, 1];
  temperatureGains(temperature, a.temperature);
  tintGains(tint, a.tint);
  return [0, 1, 2].map(i => Math.min(1, graded[i]! * temperature[i]! * tint[i]!) * 255) as Rgb;
}

async function layer(page: Page, id: string) {
  const s = await rootSummary<any>(page);
  return s.tracks.flatMap((t: any) => t.layers).find((l: any) => l.id === id);
}

async function sample(page: Page, x: number): Promise<Rgb> {
  const s = await page.evaluate(async x => {
    const hook = (window as any).__weftcutTest;
    hook.weftcutSeekUs(0);
    return hook.weftcutSampleComposite(x, 64);
  }, x);
  return [s.r, s.g, s.b];
}

const miss = (got: readonly number[], want: readonly number[]) => Math.max(...got.map((v, i) => Math.abs(v - want[i]!)));

function exportedPixel(video: string, x: number): Rgb {
  const rgb = execFileSync(ffmpeg, ['-v', 'error', '-i', video, '-vf', `crop=2:2:${x}:64`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  return [rgb[0]!, rgb[1]!, rgb[2]!];
}

test('temperature, tint and gamma: picker, MCP, the direction each moves a grey, fixed black and white, undo, save/reopen and export', async () => {
  test.setTimeout(150_000);
  const parent = tmpDir('weftcut-white-balance-');
  const png = new PNG({ width: 512, height: 128 });
  for (let y = 0; y < 128; y++) for (let x = 0; x < 512; x++) {
    const i = (y * 512 + x) * 4, value = GREYS[Math.floor(x / 128)]!;
    png.data[i] = value; png.data[i + 1] = value; png.data[i + 2] = value; png.data[i + 3] = 255;
  }
  const image = path.join(parent, 'grey-chart.png');
  fs.writeFileSync(image, PNG.sync.write(png));
  const { app, page } = await launchApp();
  let client: Client | undefined;
  try {
    await newProject(page, { parentFolder: parent, name: 'White balance test', canvas: { width: 512, height: 128, fpsNum: 30, fpsDen: 1 } });
    const placed = await importAndPlaceMedia(page, { mediaAbsPath: image });
    await waitForHook(page, 'revealLayer');
    await page.evaluate(id => (window as any).__weftcutTest.revealLayer({ layerId: id }), placed.layerId);
    await page.locator('.weft-dock-tab[data-panel-kind="effect"]').click();

    // Each kind is offered by the picker under its name and, once added, shows
    // its Amount control in the inspector.
    const ids = {} as Record<Kind, string>;
    for (const [n, kind] of KINDS.entries()) {
      await page.getByTestId('effect-add').click();
      const pick = page.getByTestId(`effect-pick-${kind}`);
      await expect(pick).toContainText(kind[0]!.toUpperCase() + kind.slice(1));
      await pick.click();
      await expect.poll(async () => (await layer(page, placed.layerId)).effects.length).toBe(n + 1);
      const effect = (await layer(page, placed.layerId)).effects[n];
      expect(effect.kind).toBe(kind);
      ids[kind] = effect.id;
      await expect(page.getByTestId(`effect-param-${effect.id}-amount`)).toBeVisible();
    }

    const info = await page.evaluate(() => (window as any).api.mcp.getInfo());
    client = new Client({ name: 'white-balance-test', version: '1' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }));
    const addTool = (await client.listTools()).tools.find(t => t.name === 'add_effect')!;
    for (const kind of KINDS) expect(JSON.stringify(addTool.inputSchema)).toContain(`"${kind}"`);

    /** Set all three amounts over MCP, then wait until every column of the
     *  preview shows what the references predict: the witness that the edit
     *  reached the composite, and the check that it is the right colour. */
    const grade = async (amounts: Amounts) => {
      for (const kind of KINDS) {
        const r = await client!.callTool({ name: 'update_effect', arguments: { layer_id: placed.layerId, effect_id: ids[kind], patch: { params: { amount: amounts[kind] } } } });
        expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
      }
      const got = {} as Record<(typeof GREYS)[number], Rgb>;
      const bound = previewLevels(KINDS.filter(kind => amounts[kind] !== 0).length);
      for (const level of GREYS) {
        await expect.poll(async () => miss(got[level] = await sample(page, column(level)), expected(level, amounts)),
          { message: `grey ${level} at ${JSON.stringify(amounts)}`, timeout: 20_000 }).toBeLessThanOrEqual(bound);
      }
      return got;
    };

    await waitForHook(page, 'weftcutSampleComposite');
    // The hook is installed before the preview registers its bridge, and until
    // then it throws, which `expect.poll` does not retry.
    await page.waitForFunction(() => {
      try { (window as any).__weftcutTest.weftcutSeekUs(0); return true; } catch { return false; }
    });

    // At 0 all three are the identity.
    await grade(NEUTRAL);

    // Every grade below keeps black black: the white balance is a gain and
    // gamma's curve is pinned at 0.
    const warm = await grade({ ...NEUTRAL, temperature: 100 });
    expect(warm[128][0], 'warmer: red above blue on a grey').toBeGreaterThan(warm[128][2] + APART);
    expect(miss(warm[0], [0, 0, 0])).toBeLessThanOrEqual(1);
    const cool = await grade({ ...NEUTRAL, temperature: -100 });
    expect(cool[128][2], 'cooler: blue above red on a grey').toBeGreaterThan(cool[128][0] + APART);
    expect(miss(cool[0], [0, 0, 0])).toBeLessThanOrEqual(1);

    const magenta = await grade({ ...NEUTRAL, tint: 100 });
    expect(magenta[128][0], 'magenta: red above green').toBeGreaterThan(magenta[128][1] + APART);
    expect(magenta[128][2], 'magenta: blue above green').toBeGreaterThan(magenta[128][1] + APART);
    const green = await grade({ ...NEUTRAL, tint: -100 });
    expect(green[128][1], 'green: green above red').toBeGreaterThan(green[128][0] + APART);
    expect(green[128][1], 'green: green above blue').toBeGreaterThan(green[128][2] + APART);
    expect(miss(green[0], [0, 0, 0])).toBeLessThanOrEqual(1);

    for (const amount of [40, -40]) {
      const curved = await grade({ ...NEUTRAL, gamma: amount });
      for (const level of [64, 128] as const) {
        const [r, g, b] = curved[level];
        expect(Math.abs(r - g) + Math.abs(g - b), `gamma keeps grey ${level} neutral`).toBeLessThanOrEqual(APART);
        if (amount > 0) expect(r, `gamma ${amount} lifts ${level}`).toBeGreaterThan(level + APART);
        else expect(r, `gamma ${amount} deepens ${level}`).toBeLessThan(level - APART);
      }
      expect(miss(curved[0], [0, 0, 0]), `gamma ${amount} keeps black`).toBeLessThanOrEqual(1);
      expect(miss(curved[255], [255, 255, 255]), `gamma ${amount} keeps white`).toBeLessThanOrEqual(1);
    }

    // All three at once, the state that is saved and exported.
    const final: Amounts = { gamma: 40, temperature: 60, tint: 30 };
    const before = (await layer(page, placed.layerId)).effects.map((e: any) => e.params.amount);
    const graded = await grade(final);
    await invokeCmd(page, 'project_undo');
    await expect.poll(async () => (await layer(page, placed.layerId)).effects[2].params.amount).toEqual(before[2]);
    await invokeCmd(page, 'project_redo');
    await expect.poll(async () => (await layer(page, placed.layerId)).effects[2].params.amount).toEqual({ mode: 'Static', value: final.tint });

    await invokeCmd(page, 'project_save');
    await invokeCmd(page, 'project_open', { path: path.join(parent, 'White balance test') });
    const reopened = (await layer(page, placed.layerId)).effects;
    expect(reopened.map((e: any) => [e.kind, e.params.amount])).toEqual(KINDS.map(kind => [kind, { mode: 'Static', value: final[kind] }]));

    const video = path.join(parent, 'white-balance.mp4');
    const exported = await driveExport(page, { outputAbsPath: video, settings: { encoderEngine: 'native', hwAccel: 'software', includeAudio: false, audio: { include: false } }, range: { startUs: 0, endUs: 1_000_000 } }, { hook: 'exportTimeline', timeout: 90_000 });
    expect(exported.done.ok, exported.done.error).toBe(true);
    for (const level of GREYS) {
      expect(miss(exportedPixel(video, column(level)), graded[level]), `export matches preview on grey ${level}`).toBeLessThanOrEqual(EXPORT_LEVELS);
    }
  } finally { await client?.close(); await app.close(); }
});
