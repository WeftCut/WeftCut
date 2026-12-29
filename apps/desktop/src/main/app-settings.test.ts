import { exportPresetValues } from '../shared/export-presets';
import { mergeSettings } from '../shared/exportSettings';
import { describe, it, expect, vi } from 'vitest'
import { createAppSettingsStore, type AppSettingsFs } from './app-settings'
import { ATOMIC_TEMP_SUFFIX, writeFileAtomic } from './atomicWrite'
import { errno, memAtomicIo } from './state/__tests__/fixtures/memAtomicIo'
import {
  APP_SETTINGS_DEFAULTS, DELTA_WINDOW_MAX_US, DELTA_WINDOW_MIN_US, PREVIEW_SNAP_STRENGTH_MAX_PX,
  PREVIEW_SNAP_STRENGTH_MIN_PX, TAIL_SNAP_STRENGTH_MAX_PX, TAIL_SNAP_STRENGTH_MIN_PX,
} from '../shared/app-settings'
import { DEFAULT_PREVIEW_GRID, GRID_DIVISIONS_MAX, GRID_DIVISIONS_MIN, GRID_OPACITY_MIN } from '../shared/preview-grid'
import { DEFAULT_RECORDING_SETTINGS } from '../shared/recording'
import { LAYOUT_THEME_IDS } from '../shared/layout-theme'
import { PERFORMANCE_DEFAULTS, readPerformanceSettings } from '../shared/performance-settings'
import { playbackCalibrationRecommendation, PLAYBACK_CALIBRATION } from '../shared/playback-calibration'
import { resolvePerformanceBudgets } from '../shared/performance-budgets'
import { automaticPerformanceBudgets, DEFAULT_PERFORMANCE_POLICY } from '../shared/performance-policy'

const PATH = '/cfg/app_settings.json'
const DIR = '/cfg'

describe('layout theme persistence', () => {
  it.each([undefined, 'unknown', null, 42, '__proto__'])('recovers legacy/invalid theme %s to 1080p standard', value => {
    const { fs } = memFs({ [PATH]: JSON.stringify({ layout_theme: value }) });
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().layout_theme).toBe('1080p-standard');
  });

  it('persists all presets across restart and preserves unrelated preferences', () => {
    const { fs, files } = memFs();
    const deps = { fs, path: PATH, dir: DIR };
    const store = createAppSettingsStore(deps);
    store.apply({ language: 'zh-CN' });
    for (const layout_theme of LAYOUT_THEME_IDS) {
      store.apply({ layout_theme });
      expect(createAppSettingsStore(deps).get()).toMatchObject({ layout_theme, language: 'zh-CN' });
    }
    const before = files.get(PATH);
    expect(() => store.apply({ layout_theme: 'invalid' as never })).toThrow('Invalid layout theme');
    expect(files.get(PATH)).toBe(before);
  });
});

// Bound the way index.ts binds the settings store's fs, over an in-memory io that can fail a step.
function memFs(seed: Record<string, string> = {}) {
  const io = memAtomicIo(new Map(Object.entries(seed)))
  const files = io.files
  const fs: AppSettingsFs = {
    exists: (p) => files.has(p),
    readFile: (p) => { const v = files.get(p); if (v === undefined) throw new Error('ENOENT'); return v },
    writeFile: (p, t) => writeFileAtomic(io, p, t),
    mkdirp: () => {},
  }
  return { fs, files, io }
}
const store = (seed?: Record<string, string>) => createAppSettingsStore({ ...memFs(seed), path: PATH, dir: DIR })

describe('app-settings store', () => {
  it('defaults to an off 3×3 grid and clamps every stored value into its range', () => {
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().preview_grid).toEqual(DEFAULT_PREVIEW_GRID);
    const invalid = store({ [PATH]: JSON.stringify({
      preview_grid: { enabled: 'on', opacity: 0, column_divisions: 500, row_divisions: 0, rows: false },
    }) });
    expect(invalid.get().preview_grid).toEqual({
      ...DEFAULT_PREVIEW_GRID, opacity: GRID_OPACITY_MIN,
      column_divisions: GRID_DIVISIONS_MAX, row_divisions: GRID_DIVISIONS_MIN, rows: false,
    });
  });

  it('keeps opacity while the grid is hidden, so showing it after a restart brings the same lines back', () => {
    const { fs } = memFs();
    const deps = { fs, path: PATH, dir: DIR };
    const initial = createAppSettingsStore(deps);
    initial.apply({ preview_grid: { enabled: true, column_divisions: 12, row_divisions: 5, rows: false, opacity: 40 } });
    initial.apply({ preview_grid: { hidden: true } });

    const reopened = createAppSettingsStore(deps);
    expect(reopened.get().preview_grid).toEqual({
      ...DEFAULT_PREVIEW_GRID, enabled: true, hidden: true,
      column_divisions: 12, row_divisions: 5, rows: false, opacity: 40,
    });
    reopened.apply({ preview_grid: { hidden: false } });
    expect(createAppSettingsStore(deps).get().preview_grid).toMatchObject({ hidden: false, opacity: 40 });
  });

  it('applies a partial grid patch without resetting the other fields', () => {
    const settings = store();
    settings.apply({ preview_grid: { enabled: true, column_divisions: 8 } });
    settings.apply({ preview_grid: { row_divisions: GRID_DIVISIONS_MAX + 1 } });
    expect(settings.get().preview_grid).toEqual({
      ...DEFAULT_PREVIEW_GRID, enabled: true, column_divisions: 8, row_divisions: GRID_DIVISIONS_MAX,
    });
  });

  it('keeps screen recording settings across restart and replaces a value it does not know with the default', () => {
    const { fs } = memFs();
    const deps = { fs, path: PATH, dir: DIR };
    expect(createAppSettingsStore(deps).get().recording).toEqual(DEFAULT_RECORDING_SETTINGS);
    createAppSettingsStore(deps).apply({ recording: { fps: 60, quality: 'high' } });
    createAppSettingsStore(deps).apply({ recording: { size: '4k' as never, minimize: true, float_control: 'yes' as never } });
    expect(createAppSettingsStore(deps).get().recording).toEqual({
      ...DEFAULT_RECORDING_SETTINGS, fps: 60, quality: 'high', minimize: true,
    });
  });

  it.each([undefined, null, 'true', 1, false])('defaults export overwrite off for absent or invalid saved value %s', value => {
    expect(store({ [PATH]: JSON.stringify({ export_auto_overwrite: value }) }).get().export_auto_overwrite).toBe(false);
  });

  it('remembers export overwrite across restart, including opt-out, and rejects invalid writes', () => {
    const { fs, files } = memFs();
    const deps = { fs, path: PATH, dir: DIR };
    expect(createAppSettingsStore(deps).get().export_auto_overwrite).toBe(false);
    createAppSettingsStore(deps).apply({ export_auto_overwrite: true, language: 'zh-CN' });
    expect(createAppSettingsStore(deps).get()).toMatchObject({ export_auto_overwrite: true, language: 'zh-CN' });
    createAppSettingsStore(deps).apply({ export_auto_overwrite: false });
    expect(createAppSettingsStore(deps).get().export_auto_overwrite).toBe(false);
    const before = files.get(PATH);
    expect(() => createAppSettingsStore(deps).apply({ export_auto_overwrite: 'true' as never })).toThrow();
    expect(files.get(PATH)).toBe(before);
  });
  it('defaults update-on-quit on for old files and persists an explicit opt-out', () => {
    const { fs } = memFs({ [PATH]: JSON.stringify({ language: 'zh-CN' }) })
    const deps = { fs, path: PATH, dir: DIR }
    expect(createAppSettingsStore(deps).get().auto_install_updates_on_quit).toBe(true)
    createAppSettingsStore(deps).apply({ auto_install_updates_on_quit: false })
    expect(createAppSettingsStore(deps).get()).toMatchObject({ language: 'zh-CN', auto_install_updates_on_quit: false })
    createAppSettingsStore(deps).apply({ auto_install_updates_on_quit: true })
    expect(createAppSettingsStore(deps).get().auto_install_updates_on_quit).toBe(true)
  })
  it('shows the start screen Examples tab for old files and persists hiding it', () => {
    const { fs } = memFs({ [PATH]: JSON.stringify({ language: 'zh-CN' }) })
    const deps = { fs, path: PATH, dir: DIR }
    expect(createAppSettingsStore(deps).get().startup_examples_tab).toBe(true)
    createAppSettingsStore(deps).apply({ startup_examples_tab: false })
    expect(createAppSettingsStore(deps).get()).toMatchObject({ language: 'zh-CN', startup_examples_tab: false })
    expect(() => createAppSettingsStore(deps).apply({ startup_examples_tab: 'no' as never })).toThrow()
    expect(createAppSettingsStore(deps).get().startup_examples_tab).toBe(false)
  })
  it('persists a skipped update version and clears it with an empty string', () => {
    const { fs, files } = memFs()
    const deps = { fs, path: PATH, dir: DIR }
    expect(createAppSettingsStore(deps).get().skipped_update_version).toBeUndefined()
    createAppSettingsStore(deps).apply({ skipped_update_version: '0.6.0' })
    expect(createAppSettingsStore(deps).get().skipped_update_version).toBe('0.6.0')
    createAppSettingsStore(deps).apply({ skipped_update_version: '' })
    expect(createAppSettingsStore(deps).get().skipped_update_version).toBeUndefined()
    const before = files.get(PATH)
    expect(() => createAppSettingsStore(deps).apply({ skipped_update_version: 6 as never })).toThrow()
    expect(files.get(PATH)).toBe(before)
  })

  describe('release notes seen version', () => {
    it('remembers the version whose notes were closed across restart', () => {
      const { fs } = memFs()
      const deps = { fs, path: PATH, dir: DIR }
      expect(createAppSettingsStore(deps).get().release_notes_seen_version).toBeUndefined()
      createAppSettingsStore(deps).apply({ release_notes_seen_version: '0.9.0' })
      expect(createAppSettingsStore(deps).get().release_notes_seen_version).toBe('0.9.0')
    })
    it.each([7, '', null])('refuses version %s without writing', version => {
      const { fs, files } = memFs()
      const deps = { fs, path: PATH, dir: DIR }
      createAppSettingsStore(deps).apply({ release_notes_seen_version: '0.9.0' })
      const before = files.get(PATH)
      expect(() => createAppSettingsStore(deps).apply({ release_notes_seen_version: version as never })).toThrow()
      expect(files.get(PATH)).toBe(before)
    })
  })

  describe('example project records', () => {
    const record = { version: 'threads-v1', folder: '/home/u/Documents/Threads', walkthrough: { step: 2, closed: false } }
    it('keeps each example\'s record across restart, and removes one alone', () => {
      const { fs, files } = memFs()
      const deps = { fs, path: PATH, dir: DIR }
      createAppSettingsStore(deps).apply({ language: 'zh-CN' })
      expect(JSON.parse(files.get(PATH)!)).not.toHaveProperty('example_projects')
      createAppSettingsStore(deps).apply({ example_project_change: { id: 'threads-materials', record } })
      createAppSettingsStore(deps).apply({ example_project_change: { id: 'threads-finished', record: { version: 'threads-v1', folder: '/home/u/Documents/Threads 2' } } })
      expect(createAppSettingsStore(deps).get().example_projects?.['threads-materials']).toEqual(record)
      createAppSettingsStore(deps).apply({ example_project_change: { id: 'threads-finished', record: null } })
      expect(createAppSettingsStore(deps).get()).toMatchObject({ example_projects: { 'threads-materials': record }, language: 'zh-CN' })
    })
    it.each([
      ['an unknown id', { id: 'other', record }],
      ['a record without a folder', { id: 'threads-finished', record: { version: 'threads-v1', folder: '' } }],
    ])('refuses %s without writing', (_case, change) => {
      const { fs, files } = memFs()
      const deps = { fs, path: PATH, dir: DIR }
      createAppSettingsStore(deps).apply({ example_project_change: { id: 'threads-materials', record } })
      const before = files.get(PATH)
      expect(() => createAppSettingsStore(deps).apply({ example_project_change: change as never })).toThrow()
      expect(files.get(PATH)).toBe(before)
    })
    it('drops a hand-edited record it cannot read, alone', () => {
      const { fs } = memFs({ [PATH]: JSON.stringify({ example_projects: { 'threads-materials': record, 'threads-finished': { folder: 3 }, other: record } }) })
      expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().example_projects).toEqual({ 'threads-materials': record })
    })
  })

  describe('dismissed notices', () => {
    it('keeps no dismissal list on disk until a notice is dismissed', () => {
      const { fs, files } = memFs()
      createAppSettingsStore({ fs, path: PATH, dir: DIR }).apply({ language: 'zh-CN' })
      expect(JSON.parse(files.get(PATH)!)).not.toHaveProperty('dismissed_notices')
    })
    it('remembers a dismissal across restart, and dismissing it again changes nothing', () => {
      const { fs } = memFs()
      const deps = { fs, path: PATH, dir: DIR }
      createAppSettingsStore(deps).apply({ dismiss_notice: 'keyring_unavailable' })
      createAppSettingsStore(deps).apply({ dismiss_notice: 'keyring_unavailable' })
      createAppSettingsStore(deps).apply({ dismiss_notice: 'agent_skill_stale' })
      expect(createAppSettingsStore(deps).get().dismissed_notices).toEqual(['keyring_unavailable', 'agent_skill_stale'])
    })
    it.each([7, '', null, ['keyring_unavailable']])('refuses notice code %s without writing', code => {
      const { fs, files } = memFs()
      const deps = { fs, path: PATH, dir: DIR }
      createAppSettingsStore(deps).apply({ dismiss_notice: 'keyring_unavailable' })
      const before = files.get(PATH)
      expect(() => createAppSettingsStore(deps).apply({ dismiss_notice: code as never })).toThrow()
      expect(files.get(PATH)).toBe(before)
    })
    it('reads only distinct string codes from a hand-edited file', () => {
      const s = store({ [PATH]: JSON.stringify({ dismissed_notices: ['a', 3, 'a', null, '', 'b'] }) })
      expect(s.get().dismissed_notices).toEqual(['a', 'b'])
    })
    it.each([[[]], ['a'], [{ a: 1 }], [[1, null]]])('treats dismissed_notices %j as none', value => {
      expect(store({ [PATH]: JSON.stringify({ dismissed_notices: value }) }).get().dismissed_notices).toBeUndefined()
    })
    it('forgets dismissals whose notice is absent and keeps those still standing', () => {
      const { fs } = memFs()
      const deps = { fs, path: PATH, dir: DIR }
      const s = createAppSettingsStore(deps)
      s.apply({ dismiss_notice: 'keyring_unavailable' })
      s.apply({ dismiss_notice: 'native_decode_unavailable' })
      const pruned = s.pruneDismissedNotices(['keyring_unavailable', 'agent_skill_stale'])
      expect(pruned?.dismissed_notices).toEqual(['keyring_unavailable'])
      expect(createAppSettingsStore(deps).get().dismissed_notices).toEqual(['keyring_unavailable'])
    })
    it('a notice that returns after being absent is no longer dismissed', () => {
      const { fs, files } = memFs()
      const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
      s.apply({ dismiss_notice: 'keyring_unavailable' })
      s.pruneDismissedNotices([])
      expect(s.get().dismissed_notices).toBeUndefined()
      expect(JSON.parse(files.get(PATH)!)).not.toHaveProperty('dismissed_notices')
    })
    it('reports no change and neither writes nor commits when every dismissal still stands', () => {
      const { fs, files } = memFs()
      const committed: unknown[] = []
      const s = createAppSettingsStore({ fs, path: PATH, dir: DIR, onCommitted: settings => committed.push(settings) })
      s.apply({ dismiss_notice: 'keyring_unavailable' })
      const before = files.get(PATH)
      committed.length = 0
      expect(s.pruneDismissedNotices(['keyring_unavailable'])).toBeNull()
      expect(files.get(PATH)).toBe(before)
      expect(committed).toEqual([])
    })
    it('a prune that drops a code commits the new settings like any other change', () => {
      const committed: { dismissed_notices?: string[] }[] = []
      const s = createAppSettingsStore({ ...memFs(), path: PATH, dir: DIR, onCommitted: settings => committed.push(settings) })
      s.apply({ dismiss_notice: 'keyring_unavailable' })
      s.pruneDismissedNotices([])
      expect(committed.at(-1)?.dismissed_notices).toBeUndefined()
      expect(committed).toHaveLength(2)
    })
  })
  it('re-measures the disk size for automatic temporary cache space on every read', () => {
    const { fs } = memFs();
    let disk: number | undefined = 100 * 1024;
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 8192, cores: 4, diskMiB: () => disk });
    expect(s.get().resource_allocation!.disk_cache_mib).toBe(10240);
    disk = 200 * 1024;
    expect(s.get().resource_allocation!.disk_cache_mib).toBe(20480);
    s.apply({ resource_policy: { processing: 'low' } });
    disk = undefined;
    expect(s.get().resource_allocation!.disk_cache_mib).toBe(4096);
    s.apply({ resource_policy: { disk_cache_mib: 1024 } });
    disk = 200 * 1024;
    expect(s.get().resource_allocation!.disk_cache_mib).toBe(1024);
  });
  it('merges resource intent across windows, reprojects on restart and never reinterprets legacy caches', () => {
    const { fs, files } = memFs();
    const a = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 8192, cores: 4 });
    const b = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 8192, cores: 4 });
    a.apply({ performance: { frame_ring_mib: 700 } });
    const legacy = a.get().performance;
    a.apply({ resource_policy: { memory_mib: 4096 } });
    b.apply({ resource_policy: { processing: 'low' } });
    expect(a.get().resource_policy).toMatchObject({ memory_mib: 4096, processing: 'low' });
    expect(a.get().performance).toEqual(legacy);
    const restarted = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 65536, cores: 32 });
    expect(restarted.get().resource_allocation).toMatchObject({ memory_mib: 4096, cpu_threads: 8 });
    const before = files.get(PATH);
    expect(() => a.apply({ resource_policy: { memory_mib: -1 } })).toThrow();
    expect(files.get(PATH)).toBe(before);
  });
  it('persists advanced limits, keeps manual budgets across hardware changes and resets all overrides', () => {
    const { fs } = memFs()
    const deps = { fs, path: PATH, dir: DIR, totalMemoryMiB: 65536, gpuMemoryMiB: 16384 }
    const s = createAppSettingsStore(deps)
    expect(s.get().performance_budget).toEqual(automaticPerformanceBudgets(65536, null, 16384))
    s.apply({ performance_policy: { gpu_buffer_mib: 4096, decoder_limit: 12, buffer_frames: 6 } })
    const reload = createAppSettingsStore({ ...deps, gpuMemoryMiB: 8192 })
    expect(reload.get().performance).toMatchObject({ gpu_buffer_mib: 4096, preview_gpu_sessions: 12, preview_gpu_pool_slots: 6 })
    reload.apply({ performance_action: 'restore_defaults' })
    expect(reload.get().performance).toMatchObject({
      gpu_buffer_mib: automaticPerformanceBudgets(65536, null, 8192).gpu_buffer_mib,
      preview_gpu_sessions: PERFORMANCE_DEFAULTS.preview_gpu_sessions,
      preview_gpu_pool_slots: PERFORMANCE_DEFAULTS.preview_gpu_pool_slots,
    })
  })
  it('keeps independent automatic modes across writers, restarts and hardware capacity changes', () => {
    const { fs } = memFs()
    const a = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 32768 })
    const b = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 32768 })
    a.apply({ performance_policy: { cache_mib: 2304 } })
    b.apply({ performance_policy: { gpu_buffer_mib: 768 }, language: 'zh-CN' })
    expect(a.get().performance_policy).toEqual({ ...DEFAULT_PERFORMANCE_POLICY, cache_mib: 2304, gpu_buffer_mib: 768 })
    a.apply({ performance_policy: { cache_mib: null } })
    const small = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 4096 })
    expect(small.get().performance_budget).toEqual({ cache_mib: automaticPerformanceBudgets(4096).cache_mib, gpu_buffer_mib: 768 })
    expect(small.get().language).toBe('zh-CN')
  })

  it('saves tests without changing runtime, restores a snapshot, and resets without deleting evidence', () => {
    const { fs } = memFs()
    const deps = { fs, path: PATH, dir: DIR, totalMemoryMiB: 32768, machineId: 'test-machine', appVersion: '1', now: () => '2026-01-01T00:00:00Z' }
    const s = createAppSettingsStore(deps)
    const recommendation = playbackCalibrationRecommendation(PLAYBACK_CALIBRATION.counts.map(count => ({ count, status: count <= 5 ? 'pass' : 'slow', reasons: [] })))!
    s.apply({ performance_policy: { cache_mib: 2304, gpu_buffer_mib: 768 } })
    const before = s.get().performance
    s.apply({ performance_test_recommendation: recommendation })
    expect(s.get().performance).toEqual(before)
    const record = s.get().performance_test_profile!
    expect(record).toMatchObject({ machine_id: 'test-machine', app_version: '1', saved_at: deps.now(), budgets: { cache_mib: 2304 } })
    s.apply({ performance_action: 'restore_tested' })
    expect(s.get().performance_budget).toEqual(record.budgets)
    expect(s.get().performance?.preview_gpu_pixel_area).toBe(recommendation.maximum.preview_gpu_pixel_area)
    const active = s.get().performance
    const slower = playbackCalibrationRecommendation(PLAYBACK_CALIBRATION.counts.map(count => ({ count, status: count <= 2 ? 'pass' : 'slow', reasons: [] })))!
    s.apply({ performance_test_recommendation: slower })
    expect(s.get().performance).toEqual(active)
    s.apply({ performance_action: 'restore_defaults' })
    expect(s.get().performance).toEqual(PERFORMANCE_DEFAULTS)
    expect(s.get().performance_policy).toEqual({ ...DEFAULT_PERFORMANCE_POLICY, ...automaticPerformanceBudgets(32768) })
    expect(s.get().performance_test_profile?.calibration).toEqual(slower)
    expect(createAppSettingsStore(deps).get()).toEqual(s.get())
    s.apply({ performance_action: 'clear_test' })
    expect(s.get().performance_test_profile).toBeNull()
    expect(() => s.apply({ performance_action: 'restore_tested' })).toThrow('No compatible')
  })

  it('retains stale test evidence and manual budgets without applying stale throughput', () => {
    const { fs } = memFs()
    const deps = { fs, path: PATH, dir: DIR, machineId: 'machine-a', appVersion: '1' }
    const s = createAppSettingsStore(deps)
    const recommendation = playbackCalibrationRecommendation(PLAYBACK_CALIBRATION.counts.map(count => ({ count, status: 'pass', reasons: [] })))!
    s.apply({ performance_test_recommendation: recommendation })
    s.apply({ performance_action: 'restore_tested' })
    const moved = createAppSettingsStore({ ...deps, machineId: 'machine-b' })
    expect(moved.get().performance_test_compatible).toBe(false)
    expect(moved.get().performance_test_profile).toEqual(s.get().performance_test_profile)
    expect(moved.get().performance_budget).toEqual(s.get().performance_budget)
    expect(moved.get().performance?.preview_gpu_sessions).toBe(PERFORMANCE_DEFAULTS.preview_gpu_sessions)
    expect(() => moved.apply({ performance_action: 'restore_tested' })).toThrow('No compatible')
    moved.apply({ performance_policy: { gpu_buffer_mib: 2048 } })
    expect(moved.get().performance_budget?.gpu_buffer_mib).toBe(2048)
    moved.apply({ performance_test_recommendation: recommendation })
    expect(moved.get().performance_policy?.decode).toBe('baseline')
    expect(moved.get().performance?.preview_gpu_sessions).toBe(PERFORMANCE_DEFAULTS.preview_gpu_sessions)
  })

  it('does not trust an active test when its provenance is missing or corrupt', () => {
    const { fs, files } = memFs()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    const recommendation = playbackCalibrationRecommendation(PLAYBACK_CALIBRATION.counts.map(count => ({ count, status: 'pass', reasons: [] })))!
    s.apply({ performance_test_recommendation: recommendation })
    s.apply({ performance_action: 'restore_tested' })
    const raw = JSON.parse(files.get(PATH)!)
    files.set(PATH, JSON.stringify({ ...raw, performance_test_profile: { ...raw.performance_test_profile, saved_at: 'invalid' } }))
    expect(s.get().performance_test_profile).toBeNull()
    expect(s.get().performance?.preview_gpu_sessions).toBe(PERFORMANCE_DEFAULTS.preview_gpu_sessions)
    expect(s.get().performance_budget).toEqual(raw.performance_budget)
  })

  it('validates a policy atomically and publishes nothing when persistence fails', () => {
    const { fs, files, io } = memFs()
    const onCommitted = vi.fn()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR, onCommitted })
    s.apply({ performance_policy: { gpu_buffer_mib: 512 } })
    const before = files.get(PATH)
    for (const performance_policy of [{ cache_mib: -1 }, { gpu_buffer_mib: NaN }, { unknown: 1 }]) {
      expect(() => s.apply({ performance_policy } as never)).toThrow()
      expect(files.get(PATH)).toBe(before)
    }
    expect(() => s.apply({ performance_action: 'restore_defaults', performance_policy: {} })).toThrow()
    io.fail('write', errno('ENOSPC'))
    expect(() => s.apply({ performance_policy: { cache_mib: 2048 } })).toThrow('ENOSPC')
    expect(onCommitted).toHaveBeenCalledTimes(1)
    expect(files.get(PATH)).toBe(before)
  })

  it('starts new installations with the machine recommendation without rewriting an old file', () => {
    const { fs, files } = memFs()
    const fresh = createAppSettingsStore({ fs, path: PATH, dir: DIR, totalMemoryMiB: 16384 })
    const budgets = automaticPerformanceBudgets(16384)
    expect(fresh.get().performance_budget).toEqual(budgets)
    expect(fresh.get().performance).toEqual(resolvePerformanceBudgets(budgets))
    const legacy = { frame_ring_mib: 700, preview_gpu_pool_slots: 6 }
    files.set(PATH, JSON.stringify({ performance: legacy }))
    const old = fresh.get()
    expect(old.performance_budget).toBeNull()
    expect(old.performance?.frame_ring_mib).toBe(700)
    expect(old.performance).toEqual(readPerformanceSettings(legacy))
  })
  it('persists budget intent, derives consumers on reload, and preserves legacy values until adoption', () => {
    const { fs, files } = memFs({ [PATH]: JSON.stringify({ performance: { frame_ring_mib: 700, preview_gpu_pool_slots: 6 } }) })
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    expect(s.get().performance?.frame_ring_mib).toBe(700)
    expect(s.get().performance?.preview_gpu_pool_slots).toBe(6)
    expect(s.get().performance_budget).toBeNull()
    const budgets = { cache_mib: 2048, gpu_buffer_mib: 256 }
    s.apply({ performance_budget: budgets })
    expect(s.get().performance).toEqual(resolvePerformanceBudgets(budgets))
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().performance_budget).toEqual(budgets)
    const saved = files.get(PATH)
    expect(() => s.apply({ performance_budget: { cache_mib: -1 }, language: 'zh-CN' })).toThrow('Invalid performance budgets')
    expect(files.get(PATH)).toBe(saved)
    s.apply({ performance_budget: { gpu_buffer_mib: 512 } })
    expect(s.get().performance_budget).toEqual({ cache_mib: 2048, gpu_buffer_mib: 512 })
    s.apply({ performance: { frame_ring_mib: 700 } })
    expect(s.get().performance_budget).toBeNull()
    expect(s.get().performance?.frame_ring_mib).toBe(700)
  })
  it('persists calibrated presets and applies only their two fields atomically', () => {
    const s = store()
    const profile = playbackCalibrationRecommendation(PLAYBACK_CALIBRATION.counts.map(count => ({
      count, status: count <= 5 ? 'pass' : 'slow', reasons: [],
    })))!
    s.apply({ performance: { frame_ring_mib: 700, preview_gpu_pool_slots: 6 } })
    s.apply({ performance_calibration: profile, performance_calibration_tier: 'standard', performance: profile.standard })
    expect(s.get().performance_calibration).toEqual(profile)
    expect(s.get().performance).toMatchObject({ ...profile.standard, frame_ring_mib: 700, preview_gpu_pool_slots: 6 })
    expect(() => s.apply({ performance_calibration: { ...profile, maximum: { preview_gpu_sessions: 99, preview_gpu_pixel_area: 1 } },
      performance: profile.less })).toThrow('Invalid calibration')
    expect(s.get().performance?.preview_gpu_sessions).toBe(profile.standard.preview_gpu_sessions)
    s.apply({ performance_calibration: null, performance: null })
    expect(s.get().performance_calibration).toBeNull()
    expect(s.get().performance).toEqual(PERFORMANCE_DEFAULTS)
  })
  it('persists partial performance edits across writers, and resets only performance', () => {
    const { fs } = memFs()
    const a = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    const b = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    a.apply({ performance: { preview_gpu_sessions: 2 }, language: 'zh-CN' })
    b.apply({ performance: { motif_cache_mib: 64 } })
    expect(a.get().performance).toEqual({ ...PERFORMANCE_DEFAULTS, preview_gpu_sessions: 2, motif_cache_mib: 64 })
    a.apply({ performance: null })
    expect(b.get().performance).toEqual(PERFORMANCE_DEFAULTS)
    expect(b.get().language).toBe('zh-CN')
  })

  it('publishes only committed settings and leaves disk/runtime unchanged on invalid patches or failed writes', () => {
    const { fs, files, io } = memFs()
    const onCommitted = vi.fn()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR, onCommitted })
    s.apply({ performance: { preview_gpu_sessions: 2 } })
    const saved = files.get(PATH)
    expect(onCommitted).toHaveBeenCalledTimes(1)
    expect(() => s.apply({ language: 'en-US', performance: { motif_cache_mib: NaN } })).toThrow()
    expect(files.get(PATH)).toBe(saved)
    // Another process holds the file past every rename retry.
    io.fail('rename', errno('EPERM'))
    expect(() => s.apply({ performance: { preview_gpu_sessions: 8 } })).toThrow('EPERM')
    expect(onCommitted).toHaveBeenCalledTimes(1)
    expect(s.get().performance?.preview_gpu_sessions).toBe(2)
    expect(files.get(PATH)).toBe(saved)
    expect([...files.keys()]).toEqual([PATH])
  })

  it('saves by handing the whole settings file to the fs atomic replace, never its own temp', () => {
    const { fs } = memFs()
    const writes: string[] = []
    const write = fs.writeFile
    fs.writeFile = (p, t) => { writes.push(p); write(p, t) }
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    s.apply({ language: 'zh-CN' })
    s.apply({ dismiss_notice: 'keyring_unavailable' })
    s.pruneDismissedNotices([])
    expect(writes).toEqual([PATH, PATH, PATH])
  })

  it('replaces a temp file a crashed save left behind', () => {
    const { fs, files } = memFs({ [PATH + ATOMIC_TEMP_SUFFIX]: '{ "language": "zh' })
    createAppSettingsStore({ fs, path: PATH, dir: DIR }).apply({ language: 'en-US' })
    expect([...files.keys()]).toEqual([PATH])
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().language).toBe('en-US')
  })

  it('recovers malformed performance fields and non-object settings files', () => {
    const s = store({ [PATH]: JSON.stringify({ performance: { frame_ring_mib: 256, motif_cache_mib: 'bad' } }) })
    expect(s.get().performance).toEqual({ ...PERFORMANCE_DEFAULTS, frame_ring_mib: 256 })
    for (const body of ['null', '[]', '42']) expect(store({ [PATH]: body }).get()).toEqual(APP_SETTINGS_DEFAULTS)
  })

  it('persists personal pause presets across readers without replacing unrelated edits', () => {
    const { fs } = memFs()
    const a = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    const b = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    const preset = { id: 'one', name: ' Interview ', thresholdDb: -32, minMs: 600, padMs: 150 }
    a.apply({ pause_preset_change: { kind: 'create', preset } })
    b.apply({ pause_preset_change: { kind: 'create', preset: { ...preset, id: 'two', name: 'Lecture' } } })
    a.apply({ pause_preset_change: { kind: 'update', id: 'one', values: { thresholdDb: -30, minMs: 800, padMs: 200 } } })
    b.apply({ pause_preset_change: { kind: 'rename', id: 'one', name: 'Podcast' } })
    expect(a.get().pause_presets).toEqual([
      { id: 'one', name: 'Podcast', thresholdDb: -30, minMs: 800, padMs: 200 },
      { ...preset, id: 'two', name: 'Lecture' },
    ])
    a.apply({ language: 'zh-CN' })
    expect(b.get().pause_presets).toHaveLength(2)
    b.apply({ pause_preset_change: { kind: 'delete', id: 'one' } })
    expect(a.get().pause_presets?.map(p => p.id)).toEqual(['two'])
  })

  it('rejects duplicate names and invalid pause parameters without changing saved recipes', () => {
    const s = store()
    const preset = { id: 'one', name: 'Interview', thresholdDb: -32, minMs: 600, padMs: 150 }
    s.apply({ pause_preset_change: { kind: 'create', preset } })
    expect(() => s.apply({ pause_preset_change: { kind: 'create', preset: { ...preset, id: 'two', name: ' INTERVIEW ' } } })).toThrow('already exists')
    expect(() => s.apply({ pause_preset_change: { kind: 'update', id: 'one', values: { ...preset, padMs: 300 } } })).toThrow('Invalid')
    expect(() => s.apply({ pause_preset_change: { kind: 'update', id: 'missing', values: preset } })).toThrow('no longer exists')
    expect(s.get().pause_presets).toEqual([preset])
  })

  it('recovers valid recipes from a partly damaged library and defaults old settings', () => {
    const valid = { id: 'one', name: 'Interview', thresholdDb: -32, minMs: 600, padMs: 150 }
    const s = store({ [PATH]: JSON.stringify({ pause_presets: [null, {}, valid, valid, { ...valid, id: 'bad', padMs: -1 }] }) })
    expect(s.get().pause_presets).toEqual([valid])
    expect(store({ [PATH]: '{}' }).get().pause_presets).toBeUndefined()
  })
  it('persists and clears the default text font across independent readers', () => {
    const { fs, files } = memFs()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    s.apply({ default_text_font: '  Example Sans  ' })
    const reader = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    expect(reader.get().default_text_font).toBe('Example Sans')
    reader.apply({ language: 'en-US' })
    expect(s.get().default_text_font).toBe('Example Sans')
    reader.apply({ default_text_font: '  ' })
    expect(s.get().default_text_font).toBeUndefined()
    expect(JSON.parse(files.get(PATH)!)).not.toHaveProperty('default_text_font')
    expect(() => s.apply({ default_text_font: 42 } as never)).toThrow('must be a string')
  })

  it.each([undefined, null, 42, false, '', '   '])('uses the bundled default for invalid saved font %s', (font) => {
    expect(store({ [PATH]: JSON.stringify({ default_text_font: font }) }).get().default_text_font).toBeUndefined()
  })

  it('empty-track cleanup defaults on for old/invalid config and persists an explicit off choice', () => {
    expect(store().get().auto_delete_empty_tracks).toBe(true)
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().auto_delete_empty_tracks).toBe(true)
    expect(store({ [PATH]: '{ "auto_delete_empty_tracks": "false" }' }).get().auto_delete_empty_tracks).toBe(true)
    const { fs } = memFs()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    s.apply({ auto_delete_empty_tracks: false })
    const reader = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    expect(reader.get().auto_delete_empty_tracks).toBe(false)
    reader.apply({ display_mode: 'AllTracks' })
    expect(reader.get().auto_delete_empty_tracks).toBe(false)
    reader.apply({ auto_delete_empty_tracks: true })
    expect(s.get().auto_delete_empty_tracks).toBe(true)
  })

  it('import quick proxies default on for old/invalid config and persist an explicit off choice', () => {
    expect(store().get().build_quick_proxies_on_import).toBe(true)
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().build_quick_proxies_on_import).toBe(true)
    expect(store({ [PATH]: '{ "build_quick_proxies_on_import": 0 }' }).get().build_quick_proxies_on_import).toBe(true)
    const { fs } = memFs()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    s.apply({ build_quick_proxies_on_import: false })
    const reader = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    expect(reader.get().build_quick_proxies_on_import).toBe(false)
    reader.apply({ display_mode: 'AllTracks' })
    expect(reader.get().build_quick_proxies_on_import).toBe(false)
  })

  it('defaults when no file', () => {
    expect(store().get()).toEqual(APP_SETTINGS_DEFAULTS)
  })

  it('apply persists then reads back (independent reader)', () => {
    const { fs, files } = memFs()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    const after = s.apply({ display_mode: 'AllTracks', delta_window_us: 5_000_000, tail_snap_enabled: false, tail_snap_strength_px: 24 })
    expect(after.display_mode).toBe('AllTracks')
    expect(after.delta_window_us).toBe(5_000_000)
    expect(after.tail_snap_strength_px).toBe(24)
    const reader = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    expect(reader.get()).toEqual(after)
    expect(files.has(PATH + '.tmp')).toBe(false) // tmp promoted, not left behind
  })

  it('missing fields inherit defaults', () => {
    const s = store({ [PATH]: '{ "display_mode": "AllTracks" }' })
    const got = s.get()
    expect(got.display_mode).toBe('AllTracks')
    expect(got.delta_window_us).toBe(APP_SETTINGS_DEFAULTS.delta_window_us)
    expect(got.tail_snap_enabled).toBe(APP_SETTINGS_DEFAULTS.tail_snap_enabled)
    expect(got.tail_snap_strength_px).toBe(APP_SETTINGS_DEFAULTS.tail_snap_strength_px)
    // The preview-snap pair must default too — see app-settings.ts for why.
    expect(got.preview_snap_enabled).toBe(APP_SETTINGS_DEFAULTS.preview_snap_enabled)
    expect(got.preview_snap_strength_px).toBe(APP_SETTINGS_DEFAULTS.preview_snap_strength_px)
  })

  it('ignores the retired media drawer key without migrating or persisting it', () => {
    const { fs, files } = memFs({
      [PATH]: '{ "display_mode": "AllTracks", "media_pool_drawer_open": true }',
    })
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })

    expect(s.get()).toEqual({ ...APP_SETTINGS_DEFAULTS, display_mode: 'AllTracks' })
    s.apply({ tail_snap_enabled: false })

    const persisted = JSON.parse(files.get(PATH)!) as Record<string, unknown>
    expect(persisted).not.toHaveProperty('media_pool_drawer_open')
  })

  it('corrupt file falls back to defaults (no throw)', () => {
    const s = store({ [PATH]: '{ not valid json at all' })
    expect(s.get()).toEqual(APP_SETTINGS_DEFAULTS)
  })

  it('delta_window clamps to [1s, 5min]', () => {
    expect(store().apply({ delta_window_us: DELTA_WINDOW_MIN_US - 1 }).delta_window_us).toBe(DELTA_WINDOW_MIN_US)
    expect(store().apply({ delta_window_us: DELTA_WINDOW_MAX_US + 1 }).delta_window_us).toBe(DELTA_WINDOW_MAX_US)
  })

  it('tail_snap_strength clamps to [2, 80]', () => {
    expect(store().apply({ tail_snap_strength_px: TAIL_SNAP_STRENGTH_MIN_PX - 1 }).tail_snap_strength_px).toBe(TAIL_SNAP_STRENGTH_MIN_PX)
    expect(store().apply({ tail_snap_strength_px: TAIL_SNAP_STRENGTH_MAX_PX + 1 }).tail_snap_strength_px).toBe(TAIL_SNAP_STRENGTH_MAX_PX)
  })

  it('preview_snap_strength clamps to [2, 80], independently of the timeline pair', () => {
    expect(store().apply({ preview_snap_strength_px: PREVIEW_SNAP_STRENGTH_MIN_PX - 1 }).preview_snap_strength_px).toBe(PREVIEW_SNAP_STRENGTH_MIN_PX)
    expect(store().apply({ preview_snap_strength_px: PREVIEW_SNAP_STRENGTH_MAX_PX + 1 }).preview_snap_strength_px).toBe(PREVIEW_SNAP_STRENGTH_MAX_PX)
    // The two domains have their own dials: turning one off leaves the other be.
    const after = store().apply({ preview_snap_enabled: false })
    expect(after.preview_snap_enabled).toBe(false)
    expect(after.tail_snap_enabled).toBe(true)
  })

  it('prebake_motifs / preview_effects_enabled default and apply', () => {
    expect(store().get().prebake_motifs).toBe(false)
    expect(store().apply({ prebake_motifs: true }).prebake_motifs).toBe(true)
    expect(store().get().preview_effects_enabled).toBe(true)
    expect(store().apply({ preview_effects_enabled: false }).preview_effects_enabled).toBe(false)
  })

  it('prebake_motifs / preview_effects_enabled survive a restart through the file', () => {
    const { fs } = memFs()
    createAppSettingsStore({ fs, path: PATH, dir: DIR }).apply({ prebake_motifs: true, preview_effects_enabled: false })
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get()).toMatchObject({ prebake_motifs: true, preview_effects_enabled: false })
  })

  it('decode_engine defaults to auto, round-trips, and ignores unrecognized on-disk values', () => {
    expect(store().get().decode_engine).toBe('auto')
    expect(store().apply({ decode_engine: 'ffmpeg' }).decode_engine).toBe('ffmpeg')
    expect(store().apply({ decode_engine: 'webcodecs' }).decode_engine).toBe('webcodecs')
    // A pre-existing app_settings.json holding the field's old shape (a
    // boolean, or any other unrecognized value) falls back to the default.
    const s = store({ [PATH]: '{ "decode_engine": true }' })
    expect(s.get().decode_engine).toBe('auto')
  })

  it("migrates a persisted decode_engine 'native' to 'ffmpeg'", () => {
    const s = store({ [PATH]: '{ "decode_engine": "native" }' })
    expect(s.get().decode_engine).toBe('ffmpeg')
  })

  it("accepts 'ffmpeg' | 'webcodecs' | 'auto' and defaults other on-disk values to auto", () => {
    expect(store({ [PATH]: '{ "decode_engine": "ffmpeg" }' }).get().decode_engine).toBe('ffmpeg')
    expect(store({ [PATH]: '{ "decode_engine": "webcodecs" }' }).get().decode_engine).toBe('webcodecs')
    expect(store({ [PATH]: '{ "decode_engine": "auto" }' }).get().decode_engine).toBe('auto')
    expect(store({ [PATH]: '{ "decode_engine": "bogus" }' }).get().decode_engine).toBe('auto')
  })

  it('playback_resolution defaults to full on a file written before the field existed', () => {
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().playback_resolution).toBe('full')
    expect(store().get().playback_resolution).toBe('full')
    expect(store().apply({ playback_resolution: 'half' }).playback_resolution).toBe('half')
    expect(store().apply({ playback_resolution: 'quarter' }).playback_resolution).toBe('quarter')
    // Hand-edited / wrong-typed values degrade the same way.
    expect(store({ [PATH]: '{ "playback_resolution": "eighth" }' }).get().playback_resolution).toBe('full')
    expect(store({ [PATH]: '{ "playback_resolution": 2 }' }).get().playback_resolution).toBe('full')
  })

  it('media_pool_layout defaults to large on a file written before the field existed', () => {
    // Same additive-field trap as playback_resolution: an existing
    // app_settings.json has no key, and the renderer switches on the value —
    // undefined there would silently drop every layout class.
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().media_pool_layout).toBe('large')
    expect(store().get().media_pool_layout).toBe('large')
    expect(store().apply({ media_pool_layout: 'grid' }).media_pool_layout).toBe('grid')
    expect(store().apply({ media_pool_layout: 'list' }).media_pool_layout).toBe('list')
    // Hand-edited / wrong-typed values degrade the same way.
    expect(store({ [PATH]: '{ "media_pool_layout": "mosaic" }' }).get().media_pool_layout).toBe('large')
    expect(store({ [PATH]: '{ "media_pool_layout": 3 }' }).get().media_pool_layout).toBe('large')
  })

  it('timeline_wheel_axis defaults to horizontal on a file written before the field existed', () => {
    // Same additive-field trap once more, with a sharper failure: the renderer's
    // wheel handler switches on this value, so `undefined` would take neither
    // branch and the timeline would stop scrolling entirely.
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().timeline_wheel_axis).toBe('horizontal')
    expect(store().get().timeline_wheel_axis).toBe('horizontal')
    expect(store().apply({ timeline_wheel_axis: 'vertical' }).timeline_wheel_axis).toBe('vertical')
    // Hand-edited / wrong-typed values degrade the same way.
    expect(store({ [PATH]: '{ "timeline_wheel_axis": "diagonal" }' }).get().timeline_wheel_axis).toBe('horizontal')
    expect(store({ [PATH]: '{ "timeline_wheel_axis": 1 }' }).get().timeline_wheel_axis).toBe('horizontal')
  })

  it('timeline_follow_playhead defaults to ON on a file written before the field existed', () => {
    // The additive-boolean trap: an absent key must NOT read as false, or every
    // existing install silently loses the feature it never turned off.
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().timeline_follow_playhead).toBe(true)
    expect(store().get().timeline_follow_playhead).toBe(true)
    expect(store().apply({ timeline_follow_playhead: false }).timeline_follow_playhead).toBe(false)
    expect(store({ [PATH]: '{ "timeline_follow_playhead": false }' }).get().timeline_follow_playhead).toBe(false)
    // Hand-edited / wrong-typed values degrade to the default.
    expect(store({ [PATH]: '{ "timeline_follow_playhead": "yes" }' }).get().timeline_follow_playhead).toBe(true)
  })

  it('markers_visible defaults to ON on a file written before the field existed', () => {
    // Same additive-boolean trap as timeline_follow_playhead, and the reason
    // cross-restart persistence is asserted HERE rather than by relaunching the
    // app in e2e: an absent key must NOT read as false, or every existing
    // install opens with the marker layer silenced it never chose to silence.
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().markers_visible).toBe(true)
    expect(store().get().markers_visible).toBe(true)
    expect(store().apply({ markers_visible: false }).markers_visible).toBe(false)
    expect(store({ [PATH]: '{ "markers_visible": false }' }).get().markers_visible).toBe(false)
    // Hand-edited / wrong-typed values degrade to the default.
    expect(store({ [PATH]: '{ "markers_visible": "off" }' }).get().markers_visible).toBe(true)
    expect(store({ [PATH]: '{ "markers_visible": 0 }' }).get().markers_visible).toBe(true)
  })

  // The restart half of the same criterion: the flip has to survive the file,
  // not just the in-memory snapshot the patch returned.
  it('markers_visible survives a restart through the file', () => {
    const { fs } = memFs()
    createAppSettingsStore({ fs, path: PATH, dir: DIR }).apply({ markers_visible: false })
    const nextLaunch = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    expect(nextLaunch.get().markers_visible).toBe(false)
    expect(nextLaunch.apply({ markers_visible: true }).markers_visible).toBe(true)
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().markers_visible).toBe(true)
  })

  // The mirror image of the boolean above: this one defaults OFF, so an
  // absent key reading as false is exactly right. What still has to hold is the
  // restart — a view toggle the user turned on is a preference, not a session
  // flag, and it never enters project history to be restored from.
  it('safe_area_guides_visible defaults to OFF and survives a restart', () => {
    expect(store().get().safe_area_guides_visible).toBe(false)
    expect(store({ [PATH]: '{ "display_mode": "AllTracks" }' }).get().safe_area_guides_visible).toBe(false)
    // Hand-edited / wrong-typed values degrade to the default.
    expect(store({ [PATH]: '{ "safe_area_guides_visible": "on" }' }).get().safe_area_guides_visible).toBe(false)

    const { fs } = memFs()
    createAppSettingsStore({ fs, path: PATH, dir: DIR }).apply({ safe_area_guides_visible: true })
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().safe_area_guides_visible).toBe(true)
  })

  it('data_root round-trips, and empty/missing/corrupt degrades to unset', () => {
    // No file → unset (resolver substitutes the default).
    expect(store().get().data_root).toBeUndefined()

    const { fs, files } = memFs()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    // Set + read back through an independent reader (persisted, not in-memory).
    expect(s.apply({ data_root: '/mnt/media/weft' }).data_root).toBe('/mnt/media/weft')
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().data_root).toBe('/mnt/media/weft')
    expect(JSON.parse(files.get(PATH)!).data_root).toBe('/mnt/media/weft')

    // Empty string clears it back to unset, and is not left on disk.
    expect(s.apply({ data_root: '' }).data_root).toBeUndefined()
    expect(JSON.parse(files.get(PATH)!)).not.toHaveProperty('data_root')

    // Wrong-typed / whitespace-only on-disk values degrade to unset (no throw).
    expect(store({ [PATH]: '{ "data_root": 123 }' }).get().data_root).toBeUndefined()
    expect(store({ [PATH]: '{ "data_root": "   " }' }).get().data_root).toBeUndefined()
  })

  it('language round-trips, and empty/missing/corrupt degrades to unset', () => {
    // No file → unset (the renderer auto-detects the OS language on first run).
    expect(store().get().language).toBeUndefined()

    const { fs, files } = memFs()
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR })
    // Set + read back through an independent (persisted) reader.
    expect(s.apply({ language: 'zh-CN' }).language).toBe('zh-CN')
    expect(createAppSettingsStore({ fs, path: PATH, dir: DIR }).get().language).toBe('zh-CN')
    expect(JSON.parse(files.get(PATH)!).language).toBe('zh-CN')

    // Empty string clears it back to unset, and is not left on disk.
    expect(s.apply({ language: '' }).language).toBeUndefined()
    expect(JSON.parse(files.get(PATH)!)).not.toHaveProperty('language')

    // Wrong-typed / whitespace-only on-disk values degrade to unset (no throw).
    expect(store({ [PATH]: '{ "language": 5 }' }).get().language).toBeUndefined()
    expect(store({ [PATH]: '{ "language": "   " }' }).get().language).toBeUndefined()
  })
})

describe('export preset library persistence', () => {
  const preset = { id: 'delivery', name: 'Delivery', version: 1 as const, values: exportPresetValues(mergeSettings({ quality: 'custom', customBitrate: 6_000_000 })) };
  it('shares recipes across readers and restarts, applies atomic edits, and resets a deleted default', () => {
    const { fs } = memFs();
    const deps = { fs, path: PATH, dir: DIR };
    const a = createAppSettingsStore(deps), b = createAppSettingsStore(deps);
    a.apply({ export_preset_change: { kind: 'create', preset } });
    b.apply({ export_preset_change: { kind: 'create', preset: { ...preset, id: 'second', name: 'Second' } } });
    a.apply({ export_preset_change: { kind: 'update', id: preset.id, name: 'Renamed' }, default_export_preset_id: preset.id });
    const restarted = createAppSettingsStore(deps);
    expect(restarted.get().export_presets?.map(p => p.name)).toEqual(['Renamed', 'Second']);
    expect(restarted.get().default_export_preset_id).toBe(preset.id);
    b.apply({ export_preset_change: { kind: 'delete', id: preset.id } });
    expect(a.get().default_export_preset_id).toBe('builtin:match');
    expect(a.get().export_presets?.map(p => p.id)).toEqual(['second']);
  });
  it('rejects invalid writes atomically and recovers corrupt entries without losing other preferences', () => {
    const { fs, files } = memFs({ [PATH]: JSON.stringify({ language: 'zh-CN', default_export_preset_id: 'missing', export_presets: [preset, { ...preset, id: 'bad', version: 2 }] }) });
    const s = createAppSettingsStore({ fs, path: PATH, dir: DIR });
    expect(s.get()).toMatchObject({ language: 'zh-CN', default_export_preset_id: 'builtin:match', export_presets: [preset] });
    const before = files.get(PATH);
    expect(() => s.apply({ export_preset_change: { kind: 'create', preset: { ...preset, id: 'other', name: ' DELIVERY ' } } })).toThrow();
    expect(() => s.apply({ default_export_preset_id: 'missing' })).toThrow();
    expect(files.get(PATH)).toBe(before);
  });
});
