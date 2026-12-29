import { changeExportPresets, readExportPresets, exportPresetLibrary, DEFAULT_EXPORT_PRESET_ID } from '../shared/export-presets';
// App-level preferences persisted at <userData>/app_settings.json, owned by the
// Electron main process. One value across every project (no per-project override).
//
// The on-disk file path + JSON field names are a COMPATIBILITY SURFACE:
// existing users' app_settings.json files must keep loading, so neither may
// change without a migration.
//
// Bad-config recovery: a missing / empty / corrupt file degrades to
// all-defaults so a hand-edit mishap can't brick the editor.

import { changePausePresets, readPausePresets } from '../shared/pause-presets'
import { readPreviewGridSettings } from '../shared/preview-grid'
import { readRecordingSettings } from '../shared/recording'
import { isExampleId, readExampleRecord, readExampleRecords } from '../shared/exampleProjects'
import { isLayoutTheme, readLayoutTheme } from '../shared/layout-theme'
import { readResourcePolicy, patchResourcePolicy, resolveResourcePolicy, DEFAULT_RESOURCE_POLICY } from '../shared/resource-policy'
import { patchPerformanceSettings, readPerformanceSettings } from '../shared/performance-settings'
import { readCalibrationRecommendation } from '../shared/playback-calibration'
import { budgetsFromPerformance, readPerformanceBudgets, resolvePerformanceBudgets } from '../shared/performance-budgets'
import { DEFAULT_PERFORMANCE_POLICY, readPerformancePolicy, patchPerformancePolicy, resolvePerformancePolicy,
  readPerformanceTestProfile, performanceTestMatches, savePerformanceTestProfile, type PerformanceEnvironment } from '../shared/performance-policy'
import {
  APP_SETTINGS_DEFAULTS,
  DELTA_WINDOW_MIN_US, DELTA_WINDOW_MAX_US,
  TAIL_SNAP_STRENGTH_MIN_PX, TAIL_SNAP_STRENGTH_MAX_PX,
  PREVIEW_SNAP_STRENGTH_MIN_PX, PREVIEW_SNAP_STRENGTH_MAX_PX,
  type AppSettings, type AppSettingsPatch,
} from '../shared/app-settings'

/** Minimal fs surface — injected so tests run in-memory; node:fs in production. */
export interface AppSettingsFs {
  exists(path: string): boolean
  readFile(path: string): string
  writeFile(path: string, text: string): void
  mkdirp(dir: string): void
}

export interface AppSettingsStore {
  get(): AppSettings
  /** Apply a patch atomically; returns the post-patch settings. */
  apply(patch: AppSettingsPatch): AppSettings
  /** Drop every dismissed notice code absent from `present`, the notice set main
   *  publishes now. Returns the post-prune settings when something was dropped,
   *  null when nothing changed (no write, nothing to broadcast). */
  pruneDismissedNotices(present: readonly string[]): AppSettings | null
}

/** Strings only, first occurrence kept; an empty result is undefined so the key
 *  stays off disk. */
function readNoticeCodes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const codes = [...new Set(value.filter((c): c is string => typeof c === 'string' && c !== ''))]
  return codes.length > 0 ? codes : undefined
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi)

export function createAppSettingsStore(deps: PerformanceEnvironment & { cores?: number; diskMiB?: () => number | undefined; fs: AppSettingsFs; path: string; dir: string; onCommitted?: (settings: AppSettings) => void }): AppSettingsStore {
  const baseline = resolvePerformancePolicy(DEFAULT_PERFORMANCE_POLICY, deps.totalMemoryMiB, null, deps.gpuMemoryMiB)
  const defaults: AppSettings = { ...APP_SETTINGS_DEFAULTS, resource_policy: { ...DEFAULT_RESOURCE_POLICY }, performance_budget: baseline.budgets,
    performance_automatic_budget: baseline.automatic, performance: baseline.performance }
  // The Workspace, and with it the disk, changes while the app runs.
  const fresh = (): AppSettings => ({ ...defaults,
    resource_allocation: resolveResourcePolicy(DEFAULT_RESOURCE_POLICY, deps.totalMemoryMiB, deps.cores, deps.diskMiB?.()) })

  function project(settings: AppSettings): AppSettings {
    settings.resource_policy = readResourcePolicy(settings.resource_policy)
    settings.resource_allocation = resolveResourcePolicy(settings.resource_policy, deps.totalMemoryMiB, deps.cores, deps.diskMiB?.())
    const profile = settings.performance_test_profile
    settings.performance_test_compatible = !!profile && performanceTestMatches(profile, deps)
    settings.performance_automatic_budget = baseline.automatic
    if (settings.performance_policy) {
      // A saved result from another machine/build remains visible, but cannot
      // silently impose that machine's throughput guard here.
      const calibration = settings.performance_test_compatible ? settings.performance_calibration : null
      const resolved = resolvePerformancePolicy(settings.performance_policy, deps.totalMemoryMiB, calibration, deps.gpuMemoryMiB)
      settings.performance_budget = resolved.budgets
      settings.performance = resolved.performance
      settings.performance_automatic_budget = resolved.automatic
    }
    return settings
  }
  function read(): AppSettings {
    if (!deps.fs.exists(deps.path)) return fresh()
    let body: string
    try { body = deps.fs.readFile(deps.path) }
    catch (e) { console.warn(`[app-settings] read ${deps.path}:`, e); return fresh() }
    if (body.trim() === '') return fresh()
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(body) as Record<string, unknown> }
    catch (e) { console.warn(`[app-settings] parse ${deps.path}:`, e); return fresh() }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fresh()
    // Per-field defaulting (parity with serde #[serde(default = ...)]): a missing
    // or wrong-typed field falls back to its default; unknown keys are ignored.
    const d = APP_SETTINGS_DEFAULTS
    const calibration = readCalibrationRecommendation(parsed.performance_calibration)
    const budgets = readPerformanceBudgets(parsed.performance_budget)
    const testProfile = readPerformanceTestProfile(parsed.performance_test_profile)
    // Raw legacy settings retain their exact allocation until explicit adoption.
    // Old aggregate budgets remain manual; adoption is an explicit UI edit.
    const policy = readPerformancePolicy(parsed.performance_policy)
      ?? (parsed.performance_policy === null || budgets || parsed.performance ? null : DEFAULT_PERFORMANCE_POLICY)
    return project({
      export_auto_overwrite: parsed.export_auto_overwrite === true,
      export_presets: readExportPresets(parsed.export_presets),
      default_export_preset_id: exportPresetLibrary({ export_presets: readExportPresets(parsed.export_presets) })
        .some(p => p.id === parsed.default_export_preset_id) ? String(parsed.default_export_preset_id) : DEFAULT_EXPORT_PRESET_ID,
      auto_install_updates_on_quit: typeof parsed.auto_install_updates_on_quit === 'boolean'
        ? parsed.auto_install_updates_on_quit : true,
      startup_examples_tab: typeof parsed.startup_examples_tab === 'boolean' ? parsed.startup_examples_tab : true,
      skipped_update_version: typeof parsed.skipped_update_version === 'string' && parsed.skipped_update_version !== ''
        ? parsed.skipped_update_version : undefined,
      dismissed_notices: readNoticeCodes(parsed.dismissed_notices),
      release_notes_seen_version: typeof parsed.release_notes_seen_version === 'string' && parsed.release_notes_seen_version !== ''
        ? parsed.release_notes_seen_version : undefined,
      example_projects: readExampleRecords(parsed.example_projects),
      layout_theme: readLayoutTheme(parsed.layout_theme),
      resource_policy: readResourcePolicy(parsed.resource_policy),
      performance: budgets ? resolvePerformanceBudgets(budgets, calibration) : readPerformanceSettings(parsed.performance),
      performance_budget: budgets,
      performance_policy: policy,
      performance_test_profile: testProfile,
      performance_calibration: calibration,
      performance_calibration_tier: parsed.performance_calibration_tier === 'less' || parsed.performance_calibration_tier === 'maximum'
        ? parsed.performance_calibration_tier : 'standard',
      pause_presets: parsed.pause_presets === undefined ? undefined : readPausePresets(parsed.pause_presets),
      display_mode: parsed.display_mode === 'AllTracks' || parsed.display_mode === 'AbRoll' ? parsed.display_mode : d.display_mode,
      delta_window_us: typeof parsed.delta_window_us === 'number' ? parsed.delta_window_us : d.delta_window_us,
      tail_snap_enabled: typeof parsed.tail_snap_enabled === 'boolean' ? parsed.tail_snap_enabled : d.tail_snap_enabled,
      tail_snap_strength_px: typeof parsed.tail_snap_strength_px === 'number' ? parsed.tail_snap_strength_px : d.tail_snap_strength_px,
      // Additive pair: an app_settings.json predating preview snapping carries no
      // key here, so both MUST land on their defaults rather than undefined — the
      // settings UI reads the number straight into a slider, and the gizmo reads
      // the boolean as a gate.
      preview_snap_enabled: typeof parsed.preview_snap_enabled === 'boolean' ? parsed.preview_snap_enabled : d.preview_snap_enabled,
      preview_snap_strength_px: typeof parsed.preview_snap_strength_px === 'number' ? parsed.preview_snap_strength_px : d.preview_snap_strength_px,
      preview_grid: readPreviewGridSettings(parsed.preview_grid),
      recording: readRecordingSettings(parsed.recording),
      prebake_motifs: typeof parsed.prebake_motifs === 'boolean' ? parsed.prebake_motifs : d.prebake_motifs,
      preview_effects_enabled: typeof parsed.preview_effects_enabled === 'boolean' ? parsed.preview_effects_enabled : d.preview_effects_enabled,
      // 'native' was the persisted value's old name (pre-rename); migrate it
      // to 'ffmpeg' on load so pre-existing app_settings.json files keep
      // resolving to the same engine instead of silently falling back to
      // the default.
      decode_engine:
        parsed.decode_engine === 'native' ? 'ffmpeg'
        : parsed.decode_engine === 'ffmpeg' || parsed.decode_engine === 'webcodecs' || parsed.decode_engine === 'auto'
          ? parsed.decode_engine
          : d.decode_engine,
      // Additive field: every app_settings.json written before it existed has
      // no key here, so an unrecognized/absent value MUST land on the default
      // ("full") rather than undefined — the renderer reads it straight into a
      // <select> value and a blank one renders an empty control.
      playback_resolution:
        parsed.playback_resolution === 'full' || parsed.playback_resolution === 'half' || parsed.playback_resolution === 'quarter'
          ? parsed.playback_resolution
          : d.playback_resolution,
      // Additive boolean defaulting TRUE: absent must not read as off, or every
      // existing install would stop building the quick proxies it builds today.
      build_quick_proxies_on_import:
        typeof parsed.build_quick_proxies_on_import === 'boolean'
          ? parsed.build_quick_proxies_on_import
          : d.build_quick_proxies_on_import,
      // Additive field, same trap as playback_resolution: files written before
      // it existed have no key — an absent/unrecognized value MUST land on the
      // default ("large") so the pool keeps its legacy card layout.
      media_pool_layout:
        parsed.media_pool_layout === 'large' || parsed.media_pool_layout === 'grid' || parsed.media_pool_layout === 'list'
          ? parsed.media_pool_layout
          : d.media_pool_layout,
      // Additive field, same trap again: absent/unrecognized MUST land on the
      // default ('horizontal'). The renderer feeds it to a <select> AND to the
      // wheel handler's axis switch, where `undefined` would take neither
      // branch and leave the wheel dead.
      timeline_wheel_axis:
        parsed.timeline_wheel_axis === 'horizontal' || parsed.timeline_wheel_axis === 'vertical'
          ? parsed.timeline_wheel_axis
          : d.timeline_wheel_axis,
      // Additive booleans defaulting TRUE — the one shape where "absent" and
      // "off" must not collapse: every app_settings.json written before the
      // field existed has no key, and reading that as false would ship the
      // feature disabled to exactly the users who never chose to disable it.
      timeline_follow_playhead:
        typeof parsed.timeline_follow_playhead === 'boolean'
          ? parsed.timeline_follow_playhead
          : d.timeline_follow_playhead,
      markers_visible:
        typeof parsed.markers_visible === 'boolean'
          ? parsed.markers_visible
          : d.markers_visible,
      auto_delete_empty_tracks:
        typeof parsed.auto_delete_empty_tracks === 'boolean'
          ? parsed.auto_delete_empty_tracks
          : d.auto_delete_empty_tracks,
      // Additive boolean defaulting FALSE, so "absent" and "off" collapse
      // harmlessly here — the opposite of the pair above.
      safe_area_guides_visible:
        typeof parsed.safe_area_guides_visible === 'boolean'
          ? parsed.safe_area_guides_visible
          : d.safe_area_guides_visible,
      // Optional path; a non-string, empty, or whitespace-only value degrades to
      // unset (undefined) so the resolver falls back to the default root. Kept
      // out of the on-disk file when unset (JSON.stringify drops undefined).
      data_root:
        typeof parsed.data_root === 'string' && parsed.data_root.trim() !== ''
          ? parsed.data_root
          : d.data_root,
      // Optional locale code; a non-string / empty / whitespace-only value
      // degrades to unset (→ the renderer auto-detects the OS language). NOT
      // validated against the supported-locale set here — that list lives in
      // the renderer's i18n layer and i18next self-guards unknown codes, so
      // main stays decoupled from the UI locale set. Kept off disk when unset.
      language:
        typeof parsed.language === 'string' && parsed.language.trim() !== ''
          ? parsed.language
          : d.language,
      default_text_font: typeof parsed.default_text_font === 'string'
        ? parsed.default_text_font.trim() || undefined : d.default_text_font,
    })
  }

  // No temp+rename here: `deps.fs.writeFile` must replace the file whole, so a
  // failure or crash leaves the old text or the new (writeFileAtomic in production).
  function write(settings: AppSettings): void {
    deps.fs.mkdirp(deps.dir)
    deps.fs.writeFile(deps.path, JSON.stringify(settings, null, 2))
  }

  return {
    get: read,
    apply(patch) {
      const current = read()
      if (patch.resource_policy !== undefined) current.resource_policy = patchResourcePolicy(readResourcePolicy(current.resource_policy), patch.resource_policy)
      if (patch.performance_test_recommendation !== undefined && patch.performance_calibration !== undefined) {
        throw new Error('Choose one performance test operation')
      }
      if (patch.performance_test_recommendation !== undefined) {
        const recommendation = readCalibrationRecommendation(patch.performance_test_recommendation)
        if (!recommendation) throw new Error('Invalid performance test recommendation')
        if (current.performance_policy?.decode === 'tested' && !current.performance_test_compatible) {
          current.performance_policy = { ...current.performance_policy, decode: 'baseline' }
        }
        current.performance_test_profile = savePerformanceTestProfile(recommendation,
          (current.performance_budget ?? budgetsFromPerformance(current.performance)).cache_mib, deps)
      }
      const controls = [patch.performance, patch.performance_budget, patch.performance_policy, patch.performance_action]
        .filter(value => value !== undefined)
      if (controls.length > 1) throw new Error('Choose one performance configuration operation')
      if (patch.performance_calibration_tier !== undefined) {
        if (!['less', 'standard', 'maximum'].includes(patch.performance_calibration_tier)) throw new Error('Invalid calibration tier')
        current.performance_calibration_tier = patch.performance_calibration_tier
      }
      if (patch.performance_calibration !== undefined) {
        const profile = readCalibrationRecommendation(patch.performance_calibration)
        if (patch.performance_calibration !== null && !profile) throw new Error('Invalid calibration profile')
        current.performance_calibration = profile
        current.performance_test_profile = profile ? savePerformanceTestProfile(profile,
          (current.performance_budget ?? budgetsFromPerformance(current.performance)).cache_mib, deps) : null
      }
      if (patch.performance !== undefined) {
        current.performance_policy = null
        current.performance_budget = null
        current.performance = patchPerformanceSettings(current.performance, patch.performance)
      }
      if (patch.performance_budget !== undefined) {
        current.performance_policy = null
        const input = patch.performance_budget
        if (input === null) current.performance_budget = null
        else {
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid performance budgets')
          const budgets = readPerformanceBudgets({ ...(current.performance_budget ?? budgetsFromPerformance(current.performance)), ...input })
          if (!budgets) throw new Error('Invalid performance budgets')
          current.performance_budget = budgets
        }
      }
      if (current.performance_budget) current.performance = resolvePerformanceBudgets(current.performance_budget, current.performance_calibration ?? null)
      if (patch.performance_policy !== undefined) {
        const policy = current.performance_policy ?? { ...DEFAULT_PERFORMANCE_POLICY,
          ...(current.performance_budget ?? budgetsFromPerformance(current.performance)) }
        current.performance_policy = patchPerformancePolicy(policy, patch.performance_policy)
        if (patch.performance_policy.decode === 'tested' && (!current.performance_test_profile
          || !performanceTestMatches(current.performance_test_profile, deps))) throw new Error('No compatible performance test')
        if (patch.performance_policy.decode === 'tested') current.performance_calibration = current.performance_test_profile!.calibration
      }
      if (patch.performance_action !== undefined) {
        switch (patch.performance_action) {
          case 'restore_defaults':
            current.performance_policy = { ...DEFAULT_PERFORMANCE_POLICY, ...baseline.budgets }
            break
          case 'restore_auto': current.performance_policy = { ...DEFAULT_PERFORMANCE_POLICY }; break
          case 'restore_tested': {
            const profile = current.performance_test_profile
            if (!profile || !performanceTestMatches(profile, deps)) throw new Error('No compatible performance test')
            current.performance_policy = { ...DEFAULT_PERFORMANCE_POLICY, ...profile.budgets, decode: 'tested' }
            current.performance_calibration = profile.calibration
            break
          }
          case 'clear_test':
            current.performance_test_profile = null
            current.performance_calibration = null
            if (current.performance_policy) current.performance_policy = { ...current.performance_policy, decode: 'baseline' }
            break
          default: throw new Error('Invalid performance action')
        }
      }
      project(current)
      if (patch.export_auto_overwrite !== undefined) {
        if (typeof patch.export_auto_overwrite !== 'boolean') throw new Error('Invalid export overwrite preference')
        current.export_auto_overwrite = patch.export_auto_overwrite
      }
      if (patch.auto_install_updates_on_quit !== undefined) {
        if (typeof patch.auto_install_updates_on_quit !== 'boolean') throw new Error('Invalid update preference')
        current.auto_install_updates_on_quit = patch.auto_install_updates_on_quit
      }
      if (patch.startup_examples_tab !== undefined) {
        if (typeof patch.startup_examples_tab !== 'boolean') throw new Error('Invalid start screen preference')
        current.startup_examples_tab = patch.startup_examples_tab
      }
      if (patch.skipped_update_version !== undefined) {
        if (typeof patch.skipped_update_version !== 'string') throw new Error('Invalid skipped update version')
        current.skipped_update_version = patch.skipped_update_version === '' ? undefined : patch.skipped_update_version
      }
      if (patch.release_notes_seen_version !== undefined) {
        if (typeof patch.release_notes_seen_version !== 'string' || patch.release_notes_seen_version === '') throw new Error('Invalid release notes version')
        current.release_notes_seen_version = patch.release_notes_seen_version
      }
      if (patch.example_project_change !== undefined) {
        const { id, record } = patch.example_project_change ?? {}
        if (!isExampleId(id)) throw new Error('Invalid example project')
        const read = record === null ? null : readExampleRecord(record)
        if (record !== null && !read) throw new Error('Invalid example project record')
        const { [id]: _replaced, ...rest } = current.example_projects ?? {}
        current.example_projects = readExampleRecords(read ? { ...rest, [id]: read } : rest)
      }
      if (patch.dismiss_notice !== undefined) {
        if (typeof patch.dismiss_notice !== 'string' || patch.dismiss_notice === '') throw new Error('Invalid notice code')
        current.dismissed_notices = readNoticeCodes([...(current.dismissed_notices ?? []), patch.dismiss_notice])
      }
      if (patch.export_preset_change !== undefined) {
        current.export_presets = changeExportPresets(current.export_presets ?? [], patch.export_preset_change)
        if (!exportPresetLibrary(current).some(p => p.id === current.default_export_preset_id)) current.default_export_preset_id = DEFAULT_EXPORT_PRESET_ID
      }
      if (patch.default_export_preset_id !== undefined) {
        if (!exportPresetLibrary(current).some(p => p.id === patch.default_export_preset_id)) throw new Error('Export preset no longer exists')
        current.default_export_preset_id = patch.default_export_preset_id
      }
      if (patch.pause_preset_change !== undefined) {
        current.pause_presets = changePausePresets(current.pause_presets ?? [], patch.pause_preset_change)
      }
      if (patch.layout_theme !== undefined) {
        if (!isLayoutTheme(patch.layout_theme)) throw new Error('Invalid layout theme')
        current.layout_theme = patch.layout_theme
      }
      if (patch.display_mode !== undefined) current.display_mode = patch.display_mode
      if (patch.delta_window_us !== undefined) current.delta_window_us = clamp(patch.delta_window_us, DELTA_WINDOW_MIN_US, DELTA_WINDOW_MAX_US)
      if (patch.tail_snap_enabled !== undefined) current.tail_snap_enabled = patch.tail_snap_enabled
      if (patch.tail_snap_strength_px !== undefined) current.tail_snap_strength_px = clamp(patch.tail_snap_strength_px, TAIL_SNAP_STRENGTH_MIN_PX, TAIL_SNAP_STRENGTH_MAX_PX)
      if (patch.preview_snap_enabled !== undefined) current.preview_snap_enabled = patch.preview_snap_enabled
      if (patch.preview_snap_strength_px !== undefined) current.preview_snap_strength_px = clamp(patch.preview_snap_strength_px, PREVIEW_SNAP_STRENGTH_MIN_PX, PREVIEW_SNAP_STRENGTH_MAX_PX)
      if (patch.preview_grid !== undefined) current.preview_grid = readPreviewGridSettings({ ...current.preview_grid, ...patch.preview_grid })
      if (patch.recording !== undefined) current.recording = readRecordingSettings({ ...current.recording, ...patch.recording })
      if (patch.prebake_motifs !== undefined) current.prebake_motifs = patch.prebake_motifs
      if (patch.preview_effects_enabled !== undefined) current.preview_effects_enabled = patch.preview_effects_enabled
      if (patch.decode_engine !== undefined) current.decode_engine = patch.decode_engine
      if (patch.playback_resolution !== undefined) current.playback_resolution = patch.playback_resolution
      if (patch.build_quick_proxies_on_import !== undefined) current.build_quick_proxies_on_import = patch.build_quick_proxies_on_import
      if (patch.media_pool_layout !== undefined) current.media_pool_layout = patch.media_pool_layout
      if (patch.timeline_wheel_axis !== undefined) current.timeline_wheel_axis = patch.timeline_wheel_axis
      if (patch.timeline_follow_playhead !== undefined) current.timeline_follow_playhead = patch.timeline_follow_playhead
      if (patch.auto_delete_empty_tracks !== undefined) current.auto_delete_empty_tracks = patch.auto_delete_empty_tracks
      if (patch.markers_visible !== undefined) current.markers_visible = patch.markers_visible
      if (patch.safe_area_guides_visible !== undefined) current.safe_area_guides_visible = patch.safe_area_guides_visible
      // Empty / whitespace-only clears the field back to unset (→ default root);
      // any other value is stored verbatim. Storing undefined keeps it off disk.
      if (patch.data_root !== undefined) current.data_root = patch.data_root.trim() === '' ? undefined : patch.data_root
      // Empty / whitespace-only clears back to unset (→ auto-detect); any other
      // value stored verbatim. Storing undefined keeps it off disk.
      if (patch.language !== undefined) current.language = patch.language.trim() === '' ? undefined : patch.language
      if (patch.default_text_font !== undefined) {
        if (typeof patch.default_text_font !== 'string') throw new Error('default_text_font must be a string')
        current.default_text_font = patch.default_text_font.trim() || undefined
      }
      write(current)
      deps.onCommitted?.(current)
      return current
    },
    pruneDismissedNotices(present) {
      const current = read()
      const before = current.dismissed_notices ?? []
      const kept = before.filter(code => present.includes(code))
      if (kept.length === before.length) return null
      current.dismissed_notices = kept.length > 0 ? kept : undefined
      write(current)
      deps.onCommitted?.(current)
      return current
    },
  }
}
