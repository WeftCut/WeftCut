import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { launchApp, invokeCmd, tmpDir, waitForHook } from './helpers/driver';
import { mergeSettings } from '../../src/shared/exportSettings';
import { BUILTIN_EXPORT_PRESETS } from '../../src/shared/export-presets';
import type { McpInfoView } from '../../src/renderer/ipc';

test('MCP manages the shared preset library and exports by preset ID with per-job precedence', async () => {
  test.setTimeout(120_000);
  const { app, page } = await launchApp();
  let client: Client | undefined;
  try {
    const info = await page.evaluate(() => window.api.mcp.getInfo()) as McpInfoView;
    client = new Client({ name: 'preset-export-e2e', version: '1' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), {
      requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } },
    }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client!.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      return result.structuredContent as Record<string, any>;
    };
    const catalog = await client.listTools();
    expect(catalog.tools.map(t => t.name)).toContain('get_export_options');
    expect(catalog.tools.find(t => t.name === 'start_export')!.inputSchema.properties).toHaveProperty('preset_id');
    expect(catalog.tools.map(t => t.name)).not.toContain('app_settings_set');
    // App-level management works on the start screen, before any project exists.
    const library = await call('list_export_presets');
    expect(library.presets.map((p: { id: string }) => p.id)).toEqual(BUILTIN_EXPORT_PRESETS.map(p => p.id));
    const { preset } = await call('create_export_preset', { name: 'MCP draft', base_preset_id: 'builtin:fullhd',
      settings: { custom_bitrate: 2_000_000, resolution_height: null } });
    await call('update_export_preset', { preset_id: preset.id, default: true });
    await call('create_project', { parent_folder: tmpDir('weftcut-mcp-preset-project-'),
      name: 'Preset export', width: 640, height: 360, fps_num: 30, fps_den: 1 });
    const trackId = await invokeCmd<string>(page, 'add_track', {});
    await invokeCmd(page, 'add_text_layer', { trackId, content: 'Preset export check', tStartUs: 0, durationUs: 500_000 });
    expect((await call('get_export_options')).settings.custom_bitrate).toBe(2_000_000);
    const unsupported = await client.callTool({ name: 'start_export', arguments: { preset_id: 'missing' } });
    expect(unsupported.isError).toBe(true);
    expect(unsupported.structuredContent).toMatchObject({ code: 'invalid_params', error: 'ExportPresetNotFound' });
    // The existing export dropdown sees MCP writes live; there is no extra UI entry point.
    await waitForHook(page, 'exportTimeline');
    await expect(page.locator('.app-main')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+e');
    await page.getByRole('button', { name: 'Preset', exact: true }).click();
    await expect(page.getByRole('menuitemradio', { name: /^MCP draft/ })).toBeVisible();
    await call('update_export_preset', { preset_id: preset.id, name: 'MCP review' });
    await expect(page.getByRole('menuitemradio', { name: /^MCP review/ })).toBeVisible();
    await call('update_export_preset', { preset_id: preset.id, settings: { audio: { bitrate: 128_000 } } });
    await page.getByRole('menuitemradio', { name: /^MCP review/ }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect((await call('get_export_options', { preset_id: preset.id })).settings.audio.bitrate).toBe(128_000);
    const output = path.join(tmpDir('weftcut-mcp-preset-output-'), 'preset.mp4');
    const job = await call('start_export', { request_id: 'preset-default', output_path: output,
      settings: { encoder_engine: 'native', hw_accel: 'software', include_audio: false } });
    await expect.poll(async () => (await call('get_export_status', { job_id: job.job_id })).job.state, { timeout: 60_000 }).toBe('completed');
    expect((await call('get_export_status', { job_id: job.job_id })).job.settings.custom_bitrate).toBe(2_000_000);
    expect(statSync(output).size).toBeGreaterThan(100);
    expect(await invokeCmd(page, 'export_settings_get')).toBeNull();
    await invokeCmd(page, 'export_settings_set', { settings: mergeSettings({ quality: 'custom', customBitrate: 3_000_000 }) });
    expect((await call('get_export_options')).settings.custom_bitrate).toBe(3_000_000);
    expect((await call('get_export_options', { preset_id: preset.id })).settings.custom_bitrate).toBe(2_000_000);
    const override = await call('start_export', { request_id: 'preset-override', preset_id: preset.id, output_path: path.join(path.dirname(output), 'override.mp4'),
      settings: { custom_bitrate: 4_000_000, encoder_engine: 'native', hw_accel: 'software', include_audio: false } });
    await expect.poll(async () => (await call('get_export_status', { job_id: override.job_id })).job.state, { timeout: 60_000 }).toBe('completed');
    expect((await call('get_export_status', { job_id: override.job_id })).job.settings.custom_bitrate).toBe(4_000_000);
    expect((await call('get_export_options')).settings.custom_bitrate).toBe(3_000_000);
    const selected = await call('start_export', { request_id: 'preset-selected', preset_id: preset.id,
      output_path: path.join(path.dirname(output), 'selected.mp4'),
      settings: { encoder_engine: 'native', hw_accel: 'software', include_audio: false } });
    await expect.poll(async () => (await call('get_export_status', { job_id: selected.job_id })).job.state, { timeout: 60_000 }).toBe('completed');
    expect((await call('get_export_status', { job_id: selected.job_id })).job.settings.custom_bitrate).toBe(2_000_000);
    await call('delete_export_preset', { preset_id: preset.id });
    expect((await call('list_export_presets')).default_preset_id).toBe('builtin:match');
    expect((await invokeCmd<any>(page, 'export_settings_get')).customBitrate).toBe(3_000_000);
  } finally {
    if (client) {
      const result = await client.callTool({ name: 'get_export_status', arguments: {} }).catch(() => null);
      const job = (result?.structuredContent as { job?: { job_id?: string } | null } | undefined)?.job;
      if (job?.job_id) await client.callTool({ name: 'cancel_export', arguments: { job_id: job.job_id } }).catch(() => {});
      await client.close();
    }
    await app.close();
  }
});

test('MCP export reconnects, reports the actual renamed file, and retries publication through the shared UI', async ({ }, testInfo) => {
  test.setTimeout(180_000);
  const { app, page } = await launchApp({ locale: 'zh-CN' });
  let client: Client | undefined;
  try {
    const info = await page.evaluate(() => window.api.mcp.getInfo()) as McpInfoView;
    const connect = async () => {
      const next = new Client({ name: 'export-e2e', version: '1' }, { capabilities: {} });
      await next.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }));
      return next;
    };
    client = await connect();
    const created = await client.callTool({name:'create_project',arguments:{parent_folder:tmpDir('weftcut-mcp-export-project-'),name:'MCP export',width:640,height:360,fps_num:30,fps_den:1}});
    expect(created.isError,JSON.stringify(created)).toBeFalsy();
    // No UI navigation or readiness wait: a cold MCP-created project must be
    // able to admit an export while the editor initializes.
    const trackId = await invokeCmd<string>(page, 'add_track', {});
    await invokeCmd(page, 'add_text_layer', { trackId, content: 'Shared export', tStartUs: 0, durationUs: 1_000_000 });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client!.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      return result.structuredContent as Record<string, any>;
    };
    const output = path.join(tmpDir('weftcut-mcp-export-output-'), 'clip.mp4');
    writeFileSync(output, 'original');
    await call('get_export_options');
    const request = { request_id: 'first-export', output_path: output, settings: { encoder_engine: 'native', hw_accel: 'software', include_audio: false } };
    const started = await call('start_export', request);
    expect(started.state).toBe('preparing');
    await client.close(); client = await connect();
    const duplicate = await call('start_export', request);
    expect(duplicate.job_id).toBe(started.job_id);
    await expect.poll(async () => (await call('get_export_status', { job_id: started.job_id })).job.state, { timeout: 120_000 }).toBe('completed');
    const completed = (await call('get_export_status', { job_id: started.job_id })).job;
    expect(completed.output_path).toBe(path.join(path.dirname(output), 'clip (1).mp4'));
    expect(readFileSync(output, 'utf8')).toBe('original');
    expect(statSync(completed.output_path).size).toBeGreaterThan(100);
    await expect(page.locator('.export-progress-panel')).toContainText('clip (1).mp4');
    await testInfo.attach('export-result', { body: JSON.stringify(completed), contentType: 'application/json' });
    // A publication failure retains the completed staged file. UI retry uses
    // the same job and must not open another encoder or rerun the mux.
    await app.evaluate(({ ipcMain }) => {
      const handler = ipcMain._invokeHandlers.get('backend:invokePublished')!;
      const trace = { encodes: 0, muxes: 0, publishes: 0 };
      (globalThis as any).__exportTrace = trace;
      ipcMain._invokeHandlers.set('backend:invokePublished', (event: any, request: any) => {
        if (request.channel === 'export_video_sink_start') trace.encodes++;
        if (request.channel === 'mux_export') trace.muxes++;
        if (request.channel === 'export_job_publish' && ++trace.publishes === 1) throw new Error('Injected publication failure');
        return handler(event, request);
      });
    });
    const second = await call('start_export', { ...request, request_id: 'second-export' });
    await expect.poll(async () => (await call('get_export_status', { job_id: second.job_id })).job.state, { timeout: 120_000 }).toBe('awaiting_retry');
    const refused = await client.callTool({ name: 'add_track', arguments: {} });
    expect(refused.isError).toBe(true);
    // Declining quit must leave the job and application services usable.
    await app.evaluate(({ app, dialog }) => {
      const show = dialog.showMessageBox;
      (globalThis as any).__quitPromptAnswered = false;
      dialog.showMessageBox = (async () => {
        dialog.showMessageBox = show;
        (globalThis as any).__quitPromptAnswered = true;
        return { response: 0, checkboxChecked: false };
      }) as typeof show;
      app.quit();
    });
    // The prompt's answer is the witness that the quit was asked and declined;
    // reading the job before it would pass with the quit still undecided.
    await expect.poll(() => app.evaluate(() => (globalThis as any).__quitPromptAnswered), { timeout: 30_000 }).toBe(true);
    expect((await call('get_export_status', { job_id: second.job_id })).job.state).toBe('awaiting_retry');
    await page.locator('.export-progress-panel').getByRole('button', { name: '重试完成导出' }).click();
    await expect.poll(async () => (await call('get_export_status', { job_id: second.job_id })).job.state, { timeout: 30_000 }).toBe('completed');
    expect(await app.evaluate(() => (globalThis as any).__exportTrace)).toEqual({ encodes: 1, muxes: 1, publishes: 2 });
    // A UI job is discoverable and cancellable through MCP. Hold a mux IPC
    // before native entry to prove that cancellation does not release the edit
    // gate while a renderer stage is still outstanding.
    await app.evaluate(({ ipcMain }) => {
      const handler = ipcMain._invokeHandlers.get('backend:invokePublished')!;
      let release!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      (globalThis as any).__releaseExportMux = release;
      (globalThis as any).__exportMuxHeld = false;
      ipcMain._invokeHandlers.set('backend:invokePublished', async (event: any, request: any) => {
        if (request.channel === 'mux_export') { (globalThis as any).__exportMuxHeld = true; await barrier; }
        return handler(event, request);
      });
    });
    const cancelledOutput = path.join(path.dirname(output), 'cancelled.mp4');
    const ui = await invokeCmd<{ job_id: string }>(page, 'export_job_start', { output_path: cancelledOutput, on_conflict: 'fail' });
    await expect.poll(() => app.evaluate(() => (globalThis as any).__exportMuxHeld), { timeout: 60_000 }).toBe(true);
    expect((await call('get_export_status')).job.job_id).toBe(ui.job_id);
    expect((await call('get_export_status')).job.agent).toBe(false);
    await call('cancel_export', { job_id: ui.job_id });
    expect((await call('get_export_status')).job.phase).toBe('cancelling');
    const whileDraining = await client.callTool({ name: 'add_track', arguments: {} });
    expect(whileDraining.isError).toBe(true);
    await app.evaluate(() => (globalThis as any).__releaseExportMux());
    await expect.poll(async () => (await call('get_export_status', { job_id: ui.job_id })).job.state, { timeout: 30_000 }).toBe('cancelled');
    // The agent's cancel of the user's job is the agent's, on the job and in the log.
    expect((await call('get_export_status', { job_id: ui.job_id })).job.cancelled_by).toEqual({ kind: 'agent', client: 'export-e2e' });
    await expect.poll(async () => (await invokeCmd<any[]>(page, 'log_list'))
      .find(e => e.i18n_key === 'log.export_cancelled' && e.details?.output === cancelledOutput)?.source, { timeout: 30_000 })
      .toEqual({ kind: 'Agent', client: 'export-e2e' });
    expect((await client.callTool({ name: 'add_track', arguments: {} })).isError).toBeFalsy();
  } finally {
    await app.evaluate(() => (globalThis as any).__releaseExportMux?.()).catch(() => { });
    if (client) {
      const result = await client.callTool({ name: 'get_export_status', arguments: {} }).catch(() => null);
      const job = (result?.structuredContent as { job?: { job_id?: string } | null } | undefined)?.job;
      if (job?.job_id) await client.callTool({ name: 'cancel_export', arguments: { job_id: job.job_id } }).catch(() => { });
      await client.close();
    }
    await app.close();
  }
});

// ADR 0192 §2/§4: a hardware encoder failure offers the agent this job again
// on software, and the offered call runs. The hardware encoder is the E2E
// build's failing stand-in (export-software-retry.spec.ts).
test('MCP: a failed hardware encode offers its from_job_id software rerun, and that call exports', async () => {
  test.setTimeout(180_000);
  const { app, page } = await launchApp({ env: { WEFTCUT_E2E_FAILING_HARDWARE_ENCODER: '1' } });
  let client: Client | undefined;
  try {
    const info = await page.evaluate(() => window.api.mcp.getInfo()) as McpInfoView;
    client = new Client({ name: 'software-rerun-e2e', version: '1' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client!.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      return result.structuredContent as Record<string, any>;
    };
    await call('create_project', { parent_folder: tmpDir('weftcut-mcp-rerun-project-'), name: 'MCP rerun', width: 640, height: 360, fps_num: 30, fps_den: 1 });
    const trackId = await invokeCmd<string>(page, 'add_track', {});
    await invokeCmd(page, 'add_color_layer', { trackId, color: { r: 0, g: 1, b: 0, a: 1 }, tStartUs: 0, durationUs: 1_000_000 });
    const output = path.join(tmpDir('weftcut-mcp-rerun-output-'), 'rerun.mp4');
    const first = await call('start_export', { request_id: 'hardware', output_path: output, settings: { encoder_engine: 'native', include_audio: false } });
    const ended = (job_id: string) => expect.poll(async () => (await call('get_export_status', { job_id, wait_s: 10 })).job.state, { timeout: 120_000 })
      .toMatch(/^(completed|failed|cancelled)$/);
    await ended(first.job_id);
    const failed = (await call('get_export_status', { job_id: first.job_id })).job;
    expect(failed).toMatchObject({ state: 'failed', error: { error: 'EncoderFailed', encoder: { engine: 'native', hardware: true } } });
    const rerun = failed.error.options.find((o: { action: string; args?: { from_job_id?: string } }) => o.action === 'call' && o.args?.from_job_id);
    expect(rerun).toEqual({ action: 'call', tool: 'start_export', args: { from_job_id: first.job_id, settings: { hw_accel: 'software' } } });
    expect(failed.error.message).toContain(`from_job_id ${first.job_id}`);
    const second = await call(rerun.tool, { ...rerun.args, request_id: 'software' });
    await ended(second.job_id);
    const done = (await call('get_export_status', { job_id: second.job_id })).job;
    expect(done).toMatchObject({ state: 'completed', output_path: output, settings: { hw_accel: 'software' }, encoder: { hardware: false } });
    expect(statSync(output).size).toBeGreaterThan(100);
  } finally {
    await client?.close();
    await app.close();
  }
});

// ADR 0192 F12: a Motif frame the export cannot render fails the job naming
// the Motif, its clip, the frame's time and the Motif's code, and offers the
// Motif to look at and the job once more. Main's capture handler is the
// stand-in: it refuses every capture as `content`, as a Motif whose script
// throws does. Nothing is captured, so nothing is stored for the export to read.
test('MCP: a Motif frame that cannot render fails the job naming its Motif, clip and time', async () => {
  test.setTimeout(180_000);
  const { app, page } = await launchApp();
  let client: Client | undefined;
  try {
    const info = await page.evaluate(() => window.api.mcp.getInfo()) as McpInfoView;
    client = new Client({ name: 'motif-frame-fault-e2e', version: '1' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(info.url), { requestInit: { headers: { Authorization: `Bearer ${info.bearer_token}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client!.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result)).toBeFalsy();
      return result.structuredContent as Record<string, any>;
    };
    await call('create_project', { parent_folder: tmpDir('weftcut-mcp-motif-fault-project-'), name: 'MCP Motif fault', width: 640, height: 360, fps_num: 30, fps_den: 1 });
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers;
      if (!handlers.has('motif:capture')) throw new Error('motif:capture has no handler');
      handlers.set('motif:capture', async () => { throw new Error('[motif:content] e2e stand-in: frame(t) threw'); });
    });
    await call('add_layers', { layers: [{ t_start_us: 0, t_end_us: 1_000_000, content: { kind: 'motif', motif_id: 'countdown' } }] });
    const tracks = JSON.parse(((await client.readResource({ uri: 'project://tracks' })).contents[0] as { text: string }).text) as Array<{ layers: Array<{ layer_id: string; kind: string }> }>;
    const layerId = tracks.flatMap(t => t.layers).find(l => l.kind === 'Motif')!.layer_id;
    const output = path.join(tmpDir('weftcut-mcp-motif-fault-output-'), 'motif.mp4');
    const started = await call('start_export', { request_id: 'motif-fault', output_path: output, settings: { include_audio: false } });
    await expect.poll(async () => (await call('get_export_status', { job_id: started.job_id, wait_s: 10 })).job.state, { timeout: 120_000 })
      .toMatch(/^(completed|failed|cancelled)$/);
    const failed = (await call('get_export_status', { job_id: started.job_id })).job;
    expect(failed).toMatchObject({ state: 'failed', error: { error: 'MotifFrameFailed', motif_id: 'countdown', layer_id: layerId, cause: 'content' } });
    // The time names a frame of the clip.
    expect(failed.error.t_us).toBeGreaterThanOrEqual(0);
    expect(failed.error.t_us).toBeLessThan(1_000_000);
    expect(failed.error.options).toEqual(expect.arrayContaining([
      { action: 'call', tool: 'read_motif', args: { motif_id: 'countdown' } },
      { action: 'call', tool: 'start_export', args: { from_job_id: started.job_id } },
    ]));
    expect(failed.error.message).toContain(`from_job_id ${started.job_id}`);
  } finally {
    await client?.close();
    await app.close();
  }
});
