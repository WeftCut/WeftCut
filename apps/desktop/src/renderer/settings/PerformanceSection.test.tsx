// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { APP_SETTINGS_DEFAULTS, type AppSettings, type AppSettingsPatch } from '../../shared/app-settings';
import { BASELINE_BUDGETS, DEFAULT_PERFORMANCE_POLICY, patchPerformancePolicy, resolvePerformancePolicy } from '../../shared/performance-policy';
import { PerformanceSection } from './PerformanceSection';
import { useAppSettingsStore } from './appSettingsStore';
import i18n from '../i18n';
import { readResourcePolicy, patchResourcePolicy, resolveResourcePolicy } from '../../shared/resource-policy';
import { untestedAcceleration } from '../../shared/hardware-diagnostics';

/** How long a test waits for the section's real-time refresh to show. It only
 * ends a wait for a refresh that never comes. */
const REFRESH_SEEN_MS = 10_000


const mocks = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock('../ipc', () => ({ APP_SETTINGS_EVENTS: { changed: 'changed' }, appSettingsGet: vi.fn(), appSettingsSet: mocks.set }));
vi.mock('../state/playbackStore', () => ({ transportPause: vi.fn() }));
vi.mock('../search/searchIndexStore', () => ({ onDescribeViewChanged: vi.fn() }));
vi.mock('./probeRendererHardware', () => ({ probeRendererHardware: vi.fn().mockResolvedValue({
  webgl: { status: 'available', reason: null }, webgpu: { status: 'unavailable', reason: 'unsupported' },
}) }));
const info = vi.fn(), onError = vi.fn();
let store: { get(): AppSettings; apply(patch: AppSettingsPatch): AppSettings };
beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage('en-US');
  let settings: AppSettings = { ...APP_SETTINGS_DEFAULTS };
  store = { get: () => settings, apply: patch => {
    const policy = patch.performance_action === 'restore_defaults' ? { ...DEFAULT_PERFORMANCE_POLICY, ...BASELINE_BUDGETS }
      : patchPerformancePolicy(settings.performance_policy!, patch.performance_policy ?? {});
    const resolved = resolvePerformancePolicy(policy, 32768);
    settings = { ...settings, performance_policy: policy, performance_budget: resolved.budgets,
      performance: resolved.performance, decode_engine: patch.decode_engine ?? settings.decode_engine };
    if (patch.resource_policy !== undefined) settings.resource_policy = patchResourcePolicy(readResourcePolicy(settings.resource_policy), patch.resource_policy);
    settings.resource_allocation = resolveResourcePolicy(readResourcePolicy(settings.resource_policy), 32768, 8);
    return settings;
  } };
  useAppSettingsStore.getState().hydrate(store.get());
  mocks.set.mockImplementation(async patch => store.apply(patch));
  info.mockResolvedValue({ total_memory_mib: 32768, gpu_buffers: { used_bytes: 0, limit_bytes: 416 * 1024 * 1024, preview_bytes: 0, motif_bytes: 0 } });
  Object.defineProperty(window, 'api', { configurable: true, value: { performanceResources: { info },
    performanceCalibration: { status: vi.fn().mockResolvedValue({ available: true, running: false, report: null }) } } });
});
afterEach(cleanup);

it('omits the unsupported Windows benchmark on Linux without hiding resource controls', async () => {
  info.mockResolvedValue({ total_memory_mib: 32768, hardware: { platform: 'linux', devices: [], render_device_id: null,
    inventory_reason: null, chromium: { compositing: 'enabled', video_decode: 'enabled', video_encode: 'disabled_software' },
    acceleration: untestedAcceleration() } });
  render(<PerformanceSection onError={onError} />);
  await screen.findByRole('button', { name: 'Hardware diagnostics' });
  expect(screen.queryByRole('heading', { name: 'Test this computer (experimental)' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Run benchmark' })).toBeNull();
  expect(screen.getByLabelText('Memory target')).toBeDefined();
});

it('does not present the rendering GPU as a decoding device without a preview session', async () => {
  info.mockResolvedValue({ total_memory_mib: 8192,
    gpu_buffers: { used_bytes: 0, limit_bytes: 416 * 1024 * 1024, preview_bytes: 0, motif_bytes: 0 },
    hardware: { platform: 'linux', sampled_at: 1, render_device_id: 'gpu0', inventory_reason: null,
      chromium: { compositing: 'enabled', video_decode: 'enabled', video_encode: 'disabled_software' },
      acceleration: untestedAcceleration(), devices: [
        { id: 'gpu0', pci_address: '0000:01:00.0', vendor_id: 0x10de, device_id: 0x2508, name: 'NVIDIA Example', name_source: 'nvml',
          driver: 'nvidia', driver_version: 'example', render_nodes: ['/dev/dri/renderD128'],
          memory: { kind: 'dedicated', total_mib: 6144, used_mib: 1024, free_mib: 5120, source: 'nvml', reason: null } },
      ] } });
  render(<PerformanceSection onError={onError} />);
  expect(await screen.findByText('8.0 GiB')).toBeDefined();
  expect(screen.queryByText('NVIDIA Example')).toBeNull();
  expect(screen.getByText('No decoding sessions')).toBeDefined();
});

it('puts computer information first and refreshes decoder state independently of hardware telemetry', async () => {
  let devices: import('../render/decoder/session').PreviewDecodeDevice[] = [];
  render(<PerformanceSection onError={onError} readDecodeDevices={() => devices} />);
  expect(screen.getAllByRole('heading')[0]!.textContent).toBe('This computer');
  expect(screen.getByText('No decoding sessions')).toBeDefined();
  devices = [{ kind: 'software', backend: 'ffmpeg', device: null }];
  info.mockRejectedValue(new Error('unavailable'));
  expect(await screen.findByText('CPU (software decoding)', {}, { timeout: REFRESH_SEEN_MS })).toBeDefined();
}, 2 * REFRESH_SEEN_MS);

it('hides the Windows shared-texture ledger on copy-back platforms', async () => {
  info.mockResolvedValue({ total_memory_mib: 8192, gpu_buffer_transport: 'copy-back',
    gpu_buffers: { used_bytes: 0, limit_bytes: 416 * 1024 * 1024, preview_bytes: 0, motif_bytes: 0 } });
  render(<PerformanceSection onError={onError} />);
  await screen.findByText('8.0 GiB');
  expect(screen.queryByTestId('performance-gpu-usage')).toBeNull();
});

it('edits a budget while resource telemetry is unavailable and preserves the other budget', async () => {
  info.mockRejectedValue(new Error('unavailable'));
  store.apply({ performance_policy: { gpu_buffer_mib: 512 } });
  useAppSettingsStore.getState().hydrate(store.get());
  const user = userEvent.setup();
  render(<PerformanceSection onError={onError} />);
  const input = screen.getByLabelText('Memory target') as HTMLInputElement;
  expect(input.disabled).toBe(false);
  await user.clear(input); await user.type(input, '4');
  await waitFor(() => expect(store.get().resource_policy?.memory_mib).toBe(4096));
  expect(store.get().performance_policy?.gpu_buffer_mib).toBe(512);
  expect(document.activeElement).toBe(input);
  expect(input.disabled).toBe(false);
});

it('does not clobber ongoing input with an older save response', async () => {
  let release!: () => void;
  mocks.set.mockImplementationOnce(patch => new Promise(resolve => { release = () => resolve(store.apply(patch)); }));
  const user = userEvent.setup();
  render(<PerformanceSection onError={onError} />);
  const input = screen.getByLabelText('Memory target') as HTMLInputElement;
  await user.clear(input); await user.type(input, '4');
  await waitFor(() => expect(release).toBeDefined());
  await user.clear(input); await user.type(input, '8');
  await act(async () => release());
  expect(input.value).toBe('8');
  expect(document.activeElement).toBe(input);
  await waitFor(() => expect(store.get().resource_policy?.memory_mib).toBe(8192));
});

it('keeps a failed edit visibly unsaved and allows retrying the same value', async () => {
  mocks.set.mockRejectedValueOnce(new Error('disk full'));
  const user = userEvent.setup();
  render(<PerformanceSection onError={onError} />);
  const input = screen.getByLabelText('Memory target') as HTMLInputElement;
  await user.clear(input); await user.type(input, '4');
  await waitFor(() => expect(onError).toHaveBeenCalledWith('Error: disk full'));
  expect(input.value).toBe('4');
  expect(store.get().performance_policy?.cache_mib).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Retry save' }));
  await waitFor(() => expect(store.get().resource_policy?.memory_mib).toBe(4096));
});

it('shows diagnostics as read-only details and asks to restore defaults without touching the decode engine', async () => {
  const user = userEvent.setup();
  store.apply({ performance_policy: { cache_mib: 2304 }, decode_engine: 'webcodecs' });
  useAppSettingsStore.getState().hydrate(store.get());
  render(<PerformanceSection onError={onError} />);
  const before = store.get();
  expect(screen.getByRole('heading', { name: 'Resource usage details' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Resource usage details' })).toBeNull();
  expect(screen.getByTestId('performance-cache-usage').closest('[hidden]')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Test this computer (experimental)' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Test this computer (experimental)' })).toBeNull();
  expect(store.get()).toEqual(before);
  expect(screen.getAllByRole('textbox')).toHaveLength(2);
  expect(screen.getByRole('combobox', { name: 'Processing effort' })).toBeDefined();
  expect(screen.queryByLabelText('Concurrent decoders')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Restore defaults' }));
  // What restoring means is main's to apply; the section's part is asking for
  // it without a decode_engine key.
  await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
  expect(mocks.set.mock.calls[0]![0]).toStrictEqual({ resource_policy: null, performance_action: 'restore_defaults' });
});
