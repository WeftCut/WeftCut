import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  routeChannel,
  HYBRID_CHANNELS, SLICE_INJECTED_READS, PURE_NATIVE, PERSISTENCE, MOTIF_CHANNELS,
  CLIP_COMPUTE_CHANNELS, DIRECT_NAPI_READS, AUDIO_FX_CHANNELS, EXPORT_JOB_CHANNELS,
} from './router'
import { PRODUCTION_OPS } from './commands'
import { SAVE_STATUS_CHANNEL } from '../../shared/save-status'

// ── Partition gate manifest ──────────────────────────────────────────────────
// Every renderer `cmd` string the router classifies. KEEP IN SYNC: adding a
// channel requires adding it here AND classifying it into exactly one router
// bucket, or the gate below fails (an unclassified channel routes to
// {kind:'reject'}). The renderer-scan test below fails on a channel the
// renderer invokes that is listed nowhere. This is the single-writer safety
// backstop: no project-touching channel may reach Rust.
const ALL_CHANNELS: readonly string[] = [
  // category-A mutations → PRODUCTION_OPS (command)
  'retime_layers', 'set_preserve_pitch', 'move_layers', 'ripple_delete_gap', 'ripple_delete_part',
  'add_group_layer', 'set_scale_linked', 'set_position', 'translate_path', 'update_path_transform',
  'delete_track', 'move_track', 'correct_caption_text', 'apply_transcripts', 'set_correction_script',
  'add_track', 'separate_audio_to_new_track', 'add_color_layer',
  'add_media_layer', 'place_recording', 'add_text_layer', 'update_layer', 'update_layer_params',
  'update_layer_param_track', 'update_layer_param_tracks', 'update_param_tracks_multi', 'add_effect', 'update_effect',
  'move_effect', 'remove_effect', 'move_layer', 'move_layers_to_new_track', 'restack_layer', 'trim_layer', 'split_layer_linked',
  'links_create', 'links_dissolve', 'paste_layer', 'paste_layers', 'set_layers_enabled', 'delete_layers', 'ripple_delete_layers', 'remove_media', 'set_composition',
  'groups_create', 'groups_add_members', 'move_layers_to_composition', 'groups_ungroup', 'groups_rename', 'compositions_delete',
  'fit_composition_to_layers', 'clear_audio_solos', 'update_track_flags', 'rename_track', 'set_role_gain', 'update_role_flags',
  'add_transition', 'update_transition', 'remove_transition',
  'add_marker', 'update_marker', 'remove_marker', 'attach_marker', 'detach_marker',
  'project_undo', 'project_redo', 'project_restore_checkpoint', 'update_project_settings',
  'project_jump_to', 'project_create_checkpoint', 'project_delete_checkpoint',
  'restyle_captions', 'add_motif',
  // router special-cases (summary / history read / settings / persistence seam / agent-session)
  'project_summary', 'project_publication', 'project_history_view', 'get_project_settings', 'project_open', 'project_save_as',
  'project_new_workspace', 'project_save', 'project_close', 'project_save_status', 'agent_session_end', 'agent_session_begin',
  'project_portability', 'project_trash_motif_folder',
  'project_pack_plan', 'project_pack', 'project_pack_cancel', 'project_unpack_inspect', 'project_unpack',
  'review_view', 'review_activity_view', 'review_approve_all', 'review_revert_all', 'review_mark_seen',
  'agent_tacks_set_status', 'agent_tacks_delete', 'agent_tacks_create', 'agent_tacks_reply',
  // motif route (TS authoring + read + install + project copy update)
  'list_motifs', 'read_motif', 'create_motif', 'update_motif_files', 'export_motif', 'delete_motif',
  'publish_motif', 'list_motif_proposals', 'approve_motif_proposal', 'reject_motif_proposal',
  'list_motif_versions', 'restore_motif_version', 'delete_library_motif', 'rename_library_motif', 'update_project_motif',
  'project_trust_summary', 'trust_project', 'untrust_project', 'dismiss_project_trust',
  // pure native (no project actor)
  'ping', 'mux_export', 'export_video_encoder', 'export_video_sink_start', 'export_video_sink_finish',
  'export_video_sink_cancel', 'import_cancel', 'import_queue_list', 'report_audio_meter',
  'measure_conform_rms', 'bake_audio_fx', 'cancel_audio_fx', 'build_peaks_for_vconf',
  // audio-fx baker route (main-served: the baker holds the derived bake state)
  'audio_fx_snapshot', 'ensure_export_audio_fx', 'audio_fx_reverify',
  // hybrids (native-compute → TS-write)
  'import_media', 'drop_shot_markers', 'apply_shot_cuts', 'mark_pauses', 'remove_pauses',
  'apply_subtitles', 'synthesize_speech',
  // clip compute (actor-resolved { layer, media } slice, no actor write)
  'detect_pauses', 'transcribe_clip', 'describe_clip',
  // direct-napi reads (served by an index.ts intercept, never by the router)
  'analyze_shots', 'analyze_shots_floor', 'shot_floor_report_cached',
  'shot_floor_sensitivity', 'shot_default_opts', 'reduce_shot_report',
  'attach_shot_stats', 'get_media_frame',
  'get_media_description', 'list_voices',
  // slice-injected native reads (receive their state slice as a call argument)
  'export_project_audio_only', 'ensure_export_audio_conform', 'ensure_conform', 'ensure_full_proxy',
  'generate_quick_proxy',
  'get_media_thumbnail', 'get_waveform_peaks',
  // backend stores (config-dir, not the project actor)
  'app_settings_get', 'app_settings_set', 'workspace_get', 'workspace_set_current',
  'workspace_set_active', 'workspace_save_baseline', 'workspace_create_profile',
  'workspace_rename_profile', 'workspace_delete_profile',
  'view_state_get', 'view_state_set', 'export_settings_get',
  'export_settings_set', 'workspace_dir', 'recents_list', 'recents_remove',
  'recents_get_reopen_on_launch', 'recents_set_reopen_on_launch', 'recents_most_recent',
  'recents_last_new_project_parent', 'keybindings_get', 'keybindings_set', 'keybindings_reset_all',
  'keybindings_export', 'keybindings_import', 'keybindings_apply_preset', 'log_list', 'log_clear',
  'log_emit', 'log_dir_path',
]

/** Channels the renderer invokes that the router never classifies: main serves
 *  each before `routeChannel` is consulted. */
const NEVER_ROUTED: ReadonlySet<string> = new Set([
  'agent_activity_snapshot', 'agent_connections', 'agent_unlock_history',
  'calibration_devices', 'calibration_input', 'calibration_publish',
  'companion_attach', 'companion_detach', 'companion_mirror_chunk', 'companion_mirror_config',
  'companion_mirror_failed', 'companion_transport',
  'compute_job_cancel', 'compute_jobs_snapshot', 'editor_ui_answer',
  'example_projects_cancel', 'example_projects_open', 'example_projects_remove_download',
  'example_projects_status', 'example_projects_walkthrough',
  'get_filmstrip_tile', 'get_waveform_levels', 'get_waveform_tile', 'import_diagnostic_milestone',
  'models_cancel', 'models_clear_downloads', 'models_install_components', 'models_list',
  'models_remove_custom', 'models_unselect', 'models_use',
  'motif_bake_reconcile', 'motif_bake_session', 'motif_bake_snapshot', 'motif_capture_frame',
  'motif_get_cover', 'motif_register_runtime',
  'playhead_report', 'prepare_retimed_audio', 'vlm_describe_get', 'vlm_describe_set',
])

const SRC = fileURLToPath(new URL('../../', import.meta.url))

/** Every non-test TypeScript source under `src/<dir>`, as [path relative to src, text]. */
function sources(dir: string): Array<[string, string]> {
  return readdirSync(join(SRC, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => [`${dir}/${f.replaceAll('\\', '/')}`, readFileSync(join(SRC, dir, f), 'utf8')])
}

/** The channel names the renderer passes to `invoke` / `invokeRaw`: a string
 *  literal, or a constant renderer or shared code declares with one. An argument
 *  that is neither is returned as `path: argument`. */
function rendererInvokes(): { channels: Set<string>; unresolved: string[] } {
  const renderer = sources('renderer')
  const constants = new Map<string, string>()
  for (const [, text] of [...renderer, ...sources('shared')])
    for (const m of text.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*['"]([a-z0-9_]+)['"]/g)) constants.set(m[1], m[2])
  const channels = new Set<string>()
  const unresolved: string[] = []
  for (const [path, text] of renderer) {
    // The argument of a call; a parameter declaration (`invoke<T>(cmd: string`) is skipped.
    for (const m of text.matchAll(/\binvoke(?:Raw)?\s*(?:<(?:[^<>()]|<[^<>]*>)*>)?\(\s*([^,)\s:]+)(\s*:)?/g)) {
      if (m[2]) continue
      const literal = /^['"]([^'"]+)['"]$/.exec(m[1])?.[1] ?? constants.get(m[1])
      if (literal) channels.add(literal)
      else unresolved.push(`${path}: ${m[1]}`)
    }
  }
  return { channels, unresolved }
}

describe('router partition gate', () => {
  it('export lifecycle channels are main-owned and never native fallthrough', () => {
    for (const channel of EXPORT_JOB_CHANNELS) expect(routeChannel(channel).kind).toBe('exportJob');
  });
  it('every channel the renderer invokes is in the manifest, or is one the router never classifies', () => {
    const { channels, unresolved } = rendererInvokes()
    // Only the generic forwarders take a channel the scan cannot name; another
    // one would hide its channels from this gate.
    expect(unresolved.sort()).toEqual(['renderer/bridge/ipc.ts: nextCmd', 'renderer/testhook/e2eHook.ts: command'])
    for (const ch of channels)
      expect(ALL_CHANNELS.includes(ch) || EXPORT_JOB_CHANNELS.has(ch) || NEVER_ROUTED.has(ch), `${ch} is listed nowhere`).toBe(true)
    for (const ch of NEVER_ROUTED) {
      expect(channels.has(ch), `${ch} is no longer invoked`).toBe(true)
      expect(routeChannel(ch).kind, ch).toBe('reject')
    }
  })
  it('every renderer channel is classified; no project-touching channel routes to rust', () => {
    const exported = [PRODUCTION_OPS, HYBRID_CHANNELS, CLIP_COMPUTE_CHANNELS, AUDIO_FX_CHANNELS, MOTIF_CHANNELS,
      PURE_NATIVE, PERSISTENCE, SLICE_INJECTED_READS, DIRECT_NAPI_READS]
    for (const ch of new Set([...ALL_CHANNELS, ...exported.flatMap((s) => [...s])])) {
      // A 'reject' here means a channel hit the unclassified default.
      expect(routeChannel(ch).kind, `${ch} unclassified (reject default)`).not.toBe('reject')
    }
    // Each project-touching set routes to its own TS kind, so none reaches rust.
    for (const ch of PRODUCTION_OPS)
      expect(routeChannel(ch).kind, ch).toBe('command')
    for (const ch of HYBRID_CHANNELS)
      expect(routeChannel(ch).kind, ch).toBe('hybrid')
    for (const ch of CLIP_COMPUTE_CHANNELS)
      expect(routeChannel(ch).kind, ch).toBe('clipCompute')
    for (const ch of MOTIF_CHANNELS)
      expect(routeChannel(ch).kind, ch).toBe('motif')
    for (const ch of AUDIO_FX_CHANNELS)
      expect(routeChannel(ch).kind, ch).toBe('audioFx')
  })

  it('an unclassified channel routes to reject (single-writer backstop)', () => {
    expect(routeChannel('totally_unknown_channel').kind).toBe('reject')
  })

  it('the allowlist sets are disjoint from each other and from hybrids/blocked/production/special', () => {
    // SPECIAL: the switch-case channels (project_open, project_save, etc.) handled
    // by dedicated Route kinds. They must never appear in any named allowlist bucket —
    // if a future refactor accidentally adds one to e.g. PURE_NATIVE the disjointness
    // check here will catch it before the partition gate silently hides the duplicate.
    // Read from routeChannel's own `case` labels: a set checked before the switch
    // would take such a channel first, so its route kind cannot say it is special.
    const routerSource = readFileSync(join(SRC, 'main/state/router.ts'), 'utf8')
    const start = routerSource.indexOf('export function routeChannel')
    const switchBody = routerSource.slice(start, routerSource.indexOf('\n}\n', start))
    const caseConstants: Record<string, string> = { SAVE_STATUS_CHANNEL }
    const SPECIAL: ReadonlySet<string> = new Set([...switchBody.matchAll(/\bcase\s+([^:]+):/g)].map((m) => {
      const label = m[1].trim()
      const literal = /^'([a-z_]+)'$/.exec(label)?.[1] ?? caseConstants[label]
      if (!literal) throw new Error(`unknown case label ${label}: add it to caseConstants`)
      return literal
    }))
    expect(SPECIAL).toContain('project_close')
    expect(SPECIAL).toContain(SAVE_STATUS_CHANNEL)
    const buckets: Array<[string, ReadonlySet<string>]> = [
      ['PURE_NATIVE', PURE_NATIVE], ['PERSISTENCE', PERSISTENCE],
      ['SLICE_INJECTED_READS', SLICE_INJECTED_READS],
      ['DIRECT_NAPI_READS', DIRECT_NAPI_READS],
      ['HYBRID_CHANNELS', HYBRID_CHANNELS],
      ['CLIP_COMPUTE_CHANNELS', CLIP_COMPUTE_CHANNELS],
      ['AUDIO_FX_CHANNELS', AUDIO_FX_CHANNELS],
      ['MOTIF_CHANNELS', MOTIF_CHANNELS],
      ['PRODUCTION_OPS', PRODUCTION_OPS as ReadonlySet<string>],
      ['SPECIAL', SPECIAL],
    ]
    for (let i = 0; i < buckets.length; i++)
      for (let j = i + 1; j < buckets.length; j++)
        for (const ch of buckets[i][1])
          expect(buckets[j][1].has(ch), `${ch} in both ${buckets[i][0]} and ${buckets[j][0]}`).toBe(false)
  })
})

describe('routeChannel', () => {
  it('routes every PRODUCTION_OPS channel to command', () => {
    for (const ch of PRODUCTION_OPS) expect(routeChannel(ch).kind).toBe('command')
  })
  it('routes reads + persistence + save to dedicated TS handlers', () => {
    expect(routeChannel('project_summary').kind).toBe('summary')
    expect(routeChannel('get_project_settings').kind).toBe('projectSettings')
    expect(routeChannel('project_open').kind).toBe('open')
    expect(routeChannel('project_save_as').kind).toBe('saveAs')
    expect(routeChannel('project_new_workspace').kind).toBe('newWorkspace')
    expect(routeChannel('project_save').kind).toBe('save')
    expect(routeChannel('agent_session_end').kind).toBe('agentSessionEnd')
    expect(routeChannel('agent_session_begin').kind).toBe('agentSessionBegin')
  })
  // The history panel's four channels: three actions ride the command route, but
  // the view is a READ and must never reach the command route — that is what
  // keeps it out of the undo stack and off the dirty flag.
  it('routes the three history-panel actions to command', () => {
    for (const ch of ['project_jump_to', 'project_create_checkpoint', 'project_delete_checkpoint'])
      expect(routeChannel(ch), ch).toEqual({ kind: 'command' })
  })
  it('routes the review reads, approve all and revert all to their own kind, never command', () => {
    for (const ch of ['review_view', 'review_activity_view', 'review_approve_all', 'review_revert_all', 'review_mark_seen']) {
      expect(routeChannel(ch)).toEqual({ kind: 'review' })
      expect(PRODUCTION_OPS.has(ch)).toBe(false)
    }
  })
  it('routes the panel tack actions to their own kind, never command', () => {
    for (const ch of ['agent_tacks_set_status', 'agent_tacks_delete']) {
      expect(routeChannel(ch)).toEqual({ kind: 'tacks' })
      expect(PRODUCTION_OPS.has(ch)).toBe(false)
    }
  })
  it('routes project_history_view to its own read kind, not command', () => {
    expect(routeChannel('project_history_view')).toEqual({ kind: 'historyView' })
    expect(PRODUCTION_OPS.has('project_history_view')).toBe(false)
  })
  it('forwards independent stores + media/jobs/export to rust', () => {
    for (const ch of ['log_list','ensure_full_proxy','generate_quick_proxy','export_video_sink_start','workspace_dir','ping'])
      expect(routeChannel(ch).kind).toBe('rust')
  })
  it('routes export_settings_get/set to the exportSettings TS handler (migrated off rust)', () => {
    expect(routeChannel('export_settings_get').kind).toBe('exportSettings')
    expect(routeChannel('export_settings_set').kind).toBe('exportSettings')
  })
  it('routes all 5 keybindings channels to the keybindings TS handler (migrated off rust)', () => {
    for (const ch of ['keybindings_get', 'keybindings_set', 'keybindings_reset_all', 'keybindings_export', 'keybindings_import', 'keybindings_apply_preset'])
      expect(routeChannel(ch).kind, ch).toBe('keybindings')
  })
  it('routes app_settings_get/set to the appSettings TS handler (migrated off rust)', () => {
    expect(routeChannel('app_settings_get').kind).toBe('appSettings')
    expect(routeChannel('app_settings_set').kind).toBe('appSettings')
  })
  it('routes view_state_get/set to the viewState TS handler (migrated off rust)', () => {
    expect(routeChannel('view_state_get').kind).toBe('viewState')
    expect(routeChannel('view_state_set').kind).toBe('viewState')
  })
  it('routes every workspace channel to the workspace TS handler (app-level Dock arrangement + named profiles)', () => {
    for (const ch of [
      'workspace_get', 'workspace_set_current', 'workspace_set_active',
      'workspace_save_baseline', 'workspace_create_profile',
      'workspace_rename_profile', 'workspace_delete_profile',
    ])
      expect(routeChannel(ch).kind, ch).toBe('workspace')
  })
  it('routes all 6 recents channels to the recents TS handler (migrated off rust)', () => {
    for (const ch of ['recents_list', 'recents_remove', 'recents_get_reopen_on_launch', 'recents_set_reopen_on_launch', 'recents_most_recent', 'recents_last_new_project_parent'])
      expect(routeChannel(ch).kind, ch).toBe('recents')
  })
  it('routes import_media to hybrid', () => {
    expect(routeChannel('import_media').kind).toBe('hybrid')
  })
  // One canonical cut list, two verbs over it: both marker channels are hybrids
  // for the same reason — Rust scans and reduces, the actor commits — and
  // `drop_shot_markers` is `apply_shot_cuts` in 'mark' mode at the defaults.
  it('routes both shot-apply channels to hybrid', () => {
    expect(routeChannel('apply_shot_cuts').kind).toBe('hybrid')
    expect(routeChannel('drop_shot_markers').kind).toBe('hybrid')
  })
  // The shot-review reads reach a direct napi method rather than an `invoke`
  // arm, so index.ts intercepts them before the router is consulted. They are
  // classified anyway: the gate's value is a complete manifest, and a channel
  // nobody listed is a channel nobody checked.
  it('classifies every direct-napi read as read-only, never a mutation', () => {
    for (const ch of DIRECT_NAPI_READS) {
      expect(routeChannel(ch).kind, ch).toBe('rust')
      expect(PRODUCTION_OPS.has(ch), ch).toBe(false)
    }
  })
  // The write halves of the two speech recipes, reached by the renderer's
  // transcribe command and voiceover dialog under the same names the agent uses —
  // one arm and one commit shape, whoever asks.
  it('routes the two speech write channels to hybrid', () => {
    expect(routeChannel('apply_subtitles').kind).toBe('hybrid')
    expect(routeChannel('synthesize_speech').kind).toBe('hybrid')
  })
  // Read/compute, never a write: these must not reach the command route (no
  // undo entry, no dirty flag) and must not reach bare rust either — the
  // stateless handler needs the actor-resolved slice index.ts injects.
  it('routes the three clip-compute channels to their own read kind', () => {
    for (const ch of ['detect_pauses', 'transcribe_clip', 'describe_clip'])
      expect(routeChannel(ch), ch).toEqual({ kind: 'clipCompute' })
    for (const ch of ['detect_pauses', 'transcribe_clip', 'describe_clip'])
      expect(PRODUCTION_OPS.has(ch), ch).toBe(false)
  })
  // `analyze_clips` takes its slices from the MCP host but has no renderer
  // channel: the pool's shot surfaces read the whole-source report through
  // `analyze_shots` instead.
  it('leaves analyze_clips unclassified as a renderer channel', () => {
    expect(routeChannel('analyze_clips').kind).toBe('reject')
  })
  // The baker's three channels are answered in main from its derived map, so
  // they must reach neither the command route (no undo entry, no dirty flag)
  // nor rust (the map only exists here).
  it('routes the three audio-fx baker channels to their own main-served kind', () => {
    for (const ch of ['audio_fx_snapshot', 'ensure_export_audio_fx', 'audio_fx_reverify']) {
      expect(routeChannel(ch), ch).toEqual({ kind: 'audioFx' })
      expect(PRODUCTION_OPS.has(ch), ch).toBe(false)
    }
  })
  // The bake primitives take explicit paths and a finished graph — no project
  // state, in either direction.
  it('routes the four audio-fx bake primitives to rust with no actor access', () => {
    for (const ch of ['measure_conform_rms', 'bake_audio_fx', 'cancel_audio_fx', 'build_peaks_for_vconf']) {
      expect(routeChannel(ch).kind, ch).toBe('rust')
      expect(PURE_NATIVE.has(ch), ch).toBe(true)
    }
  })
  it('routes motif authoring/read/install/project-copy channels to the motif route', () => {
    for (const ch of ['list_motifs', 'read_motif', 'create_motif', 'update_motif_files', 'export_motif', 'delete_motif', 'publish_motif', 'list_motif_proposals', 'approve_motif_proposal', 'reject_motif_proposal', 'list_motif_versions', 'restore_motif_version', 'delete_library_motif', 'rename_library_motif', 'update_project_motif', 'project_trust_summary', 'trust_project', 'untrust_project', 'dismiss_project_trust'])
      expect(routeChannel(ch).kind, ch).toBe('motif')
  })
  it('routes no per-Motif trust channel: the project is what the user trusts (ADR 0182)', () => {
    for (const ch of ['motif_trust_summary', 'trust_motif']) expect(routeChannel(ch).kind, ch).toBe('reject')
  })
  it('routes the portability check and its folder cleanup to the host, never to a command or rust', () => {
    for (const ch of ['project_portability', 'project_trash_motif_folder']) {
      expect(routeChannel(ch), ch).toEqual({ kind: 'portability' })
      expect(PRODUCTION_OPS.has(ch), ch).toBe(false)
    }
  })
  it('routes pack and unpack to the host, never to a command or rust: the native pack commands are main-only', () => {
    for (const ch of ['project_pack_plan', 'project_pack', 'project_pack_cancel', 'project_unpack_inspect', 'project_unpack']) {
      expect(routeChannel(ch), ch).toEqual({ kind: 'pack' })
      expect(PRODUCTION_OPS.has(ch), ch).toBe(false)
    }
    for (const ch of ['project_pack_inspect']) expect(routeChannel(ch).kind, ch).toBe('reject')
  })
})
