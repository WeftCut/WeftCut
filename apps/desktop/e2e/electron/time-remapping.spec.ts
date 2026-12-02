import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { launchApp, newProject, tmpDir, importAndPlaceMedia, invokeCmd, summary, driveExport } from './helpers/driver';

const ffmpegPlatform = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform as 'darwin' | 'win32' | 'linux'];
const ffprobe = fileURLToPath(new URL(`../../resources/ffmpeg/${ffmpegPlatform}/ffprobe${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

/// A retimed stem's layout (`jobs/conform.rs`, written by `audio/retime.rs`):
/// 8-byte magic, then u32 version, u32 sample rate, u32 channels and u64 frame
/// count, little-endian, then interleaved f32 samples.
const STEM_HEADER_LEN = 28;
function stemHeader(pcm: Buffer): { sampleRate: number; channels: number; frames: number } {
  return { sampleRate: pcm.readUInt32LE(12), channels: pcm.readUInt32LE(16), frames: Number(pcm.readBigUInt64LE(20)) };
}

/// AAC codes 1024 samples per frame, and the container's audio may carry up to
/// two frames of encoder priming and one of trailing padding (the AAC priming
/// note in `export-range-audio.spec.ts`).
const AAC_FRAME_SAMPLES = 1024;
const AAC_FRAMING_SLACK_FRAMES = 3;

const media = path.resolve(process.env.WEFTCUT_TEST_MEDIA || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/media'), 'test_tones_10s.m4a');

test('time remapping: Timing UI, undo, nested audio preparation and export', async () => {
  test.setTimeout(240_000);
  expect(existsSync(media)).toBe(true);
  const folder = tmpDir('weftcut-retime-');
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: folder, name: 'retime', canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 } });
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: media });
    const layer = async () => (await summary(page)).tracks.flatMap(t => t.layers).find(l => l.id === layerId)!;
    const before = await layer();
    await page.evaluate(id => (window as any).__weftcutTest.revealLayer({ layerId: id }), layerId);
    await page.getByRole('button', { name: 'Speed', exact: true }).click();
    const rate = page.getByRole('textbox', { name: 'Speed', exact: true });
    await expect(rate).toBeVisible();
    await rate.fill('2'); await rate.press('Enter');
    await expect.poll(async () => (await layer()).t_end_us).toBe(before.t_start_us + (before.t_end_us - before.t_start_us) / 2);
    await expect(page.getByLabel('Preserve pitch', { exact: true })).toBeChecked();
    await invokeCmd(page, 'project_undo');
    await expect.poll(async () => (await layer()).t_end_us).toBe(before.t_end_us);
    await invokeCmd(page, 'project_redo');
    await expect.poll(async () => (await layer()).t_end_us).toBe(before.t_end_us / 2);
    const group = await invokeCmd(page, 'groups_create', { layerIds: [layerId] }) as { layer_id: string };
    await invokeCmd(page, 'retime_layers', { layerIds: [group.layer_id], target: { kind: 'Rate', value: { num: 1, den: 2 } } });
    const full = await page.evaluate(() => (window as any).api.backend.invoke('project_summary', {}));
    let stems: Array<{ path: string; duration_us: number }> = [];
    await expect.poll(async () => {
      const result = await page.evaluate(id => (window as any).api.backend.invoke('prepare_retimed_audio', { compositionId: id }), full.root_id);
      stems = result.stems; return result.waiting;
    }, { timeout: 120_000, intervals: [200, 500, 1000] }).toBe(false);
    expect(stems).toHaveLength(1);
    expect(stems[0].duration_us).toBe(before.t_end_us);
    const pcm = readFileSync(stems[0].path);
    const stem = stemHeader(pcm);
    // The stem holds the whole retimed span: its frame count is the reported
    // duration on its own clock, and the file carries every one of those frames.
    expect(Math.abs(stem.frames - (stems[0].duration_us * stem.sampleRate) / 1_000_000)).toBeLessThanOrEqual(1);
    expect(pcm.length).toBe(STEM_HEADER_LEN + stem.frames * stem.channels * 4);
    expect(pcm.subarray(100_000, 110_000).some(byte => byte !== 0)).toBe(true);
    await page.evaluate(() => (window as any).__weftcutTest.transportPlay());
    await expect.poll(() => page.evaluate(() => (window as any).__weftcutTest.audioTransportSnapshot()?.phase), { timeout: 30_000 }).toBe('playing');
    await expect.poll(() => page.evaluate(() => (window as any).__weftcutTest.audioTransportSnapshot()?.positionUs ?? 0)).toBeGreaterThan(100_000);
    await page.evaluate(() => (window as any).__weftcutTest.transportPause());
    const childComp = Object.values(full.compositions as Record<string, any>).find((c: any) => c.tracks.some((t: any) => t.layers.some((l: any) => l.id === layerId))) as any;
    const isolated = await page.evaluate(({ compositionId, layerId }) => (window as any).api.backend.invoke('prepare_retimed_audio', { compositionId, layerId }), { compositionId: childComp.id, layerId });
    expect(isolated.waiting).toBe(false);
    expect(isolated.stems[0].duration_us).toBe(before.t_end_us / 2);
    const output = path.join(folder, 'retimed.m4a');
    const result = await driveExport(page, { outputAbsPath: output, settings: { includeVideo: false, includeAudio: true } }, { hook: 'exportTimeline', timeout: 120_000 });
    expect(result.done.ok, JSON.stringify(result)).toBe(true);
    // The exported audio spans the retimed timeline, within AAC's framing.
    const probe = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration,sample_rate', '-of', 'json', output], { encoding: 'utf8' })) as { streams: Array<{ duration: string; sample_rate: string }> };
    expect(probe.streams).toHaveLength(1);
    const framingUs = (AAC_FRAMING_SLACK_FRAMES * AAC_FRAME_SAMPLES * 1_000_000) / Number(probe.streams[0].sample_rate);
    expect(Math.abs(Number(probe.streams[0].duration) * 1_000_000 - before.t_end_us)).toBeLessThanOrEqual(framingUs);
  } finally { await app.close(); }
});


test('nested video rates produce the same exported frames as the equivalent flat rate', async () => {
  test.setTimeout(240_000);
  const video = path.join(path.dirname(media), 'test_1080p_30fps_6s.mp4');
  const folder = tmpDir('weftcut-retime-video-');
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: folder, name: 'retime-video', canvas: { width: 320, height: 180, fpsNum: 30, fpsDen: 1 } });
    const { layerId } = await importAndPlaceMedia(page, { mediaAbsPath: video });
    const retime = (id: string, num: number, den = 1) => invokeCmd(page, 'retime_layers', { layerIds: [id], target: { kind: 'Rate', value: { num, den } } });
    await retime(layerId, 2);
    const baseline = path.join(folder, 'flat.mp4');
    const nested = path.join(folder, 'nested.mp4');
    const run = async (outputAbsPath: string) => {
      const result = await driveExport(page, { outputAbsPath, settings: { includeVideo: true, includeAudio: false } }, { hook: 'exportTimeline' });
      expect(result.done.ok, JSON.stringify(result)).toBe(true);
    };
    await run(baseline);
    await retime(layerId, 4);
    const group = await invokeCmd<{ layer_id: string }>(page, 'groups_create', { layerIds: [layerId] });
    await retime(group.layer_id, 1, 2);
    await run(nested);
    const { analyze } = await import('../lib/analyze.mjs');
    const report = analyze({ output: nested, source: baseline, samples: [0, 15, 30, 60], ssimMin: 0.995 });
    expect(report.pass, JSON.stringify(report)).toBe(true);
  } finally { await app.close(); }
});
