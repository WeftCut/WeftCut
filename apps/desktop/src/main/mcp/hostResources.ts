// apps/desktop/src/main/mcp/hostResources.ts
// The resources the TS host serves itself, as `resources/list` and
// `resources/templates/list` advertise them. Kept apart from server.ts so the
// docs-coverage gate can read the list without the server.
//
// A TS def here WINS over the Rust static resource of the same URI
// (`mergeMcpResources` dedups by URI), which is how `project://tracks` says
// "envelopes" and means it, and how the per-composition scope is documented on
// the resource an agent actually lists.
//
// The templates are the parameterised families (`media://{id}/frame/{src_us}`
// and its kin): without `resources/templates/list` an agent finds them only
// when a tool's prose happens to name one.

import type { MediaItem } from '../state/model'

const APP_JSON = 'application/json'

export const HOST_RESOURCE_DEFS = [
  { uri: 'project://composition', name: 'Composition', mimeType: APP_JSON,
    description: "The root composition's settings — composition_id, label, canvas, fps, duration (+ pinned), sample rate, channels, colour space, background; no tracks. `?composition=<id>` reads a Group's." },
  { uri: 'project://tracks', name: 'Tracks', mimeType: APP_JSON,
    description: 'The root composition\'s tracks — { track_id, label, role, enabled, locked, muted, solo, … } — each with its layers as ENVELOPES: { layer_id, label, kind, graphic_role?, media_id?, content? (Text, first 80 chars), role? (Audio), motif_id?, composition_id? (a Group\'s), t_start_us, t_end_us, src_in_us?, src_out_us?, rate?: {num, den} (absent = 1), enabled, locked, link_id, effects: [{ effect_id, kind }], keyframed: [param_key] }. A source time src plays at t_start_us + (src - src_in_us) / rate. `?composition=<id>` for a Group\'s; project://layers/{id} for one layer in full.' },
  { uri: 'project://links', name: 'Links', mimeType: APP_JSON,
    description: "The root composition's links — { link_id, composition_id, members: [layer_id] }, as link edits answer. `?composition=<id>` for a Group's." },
  { uri: 'project://transitions', name: 'Transitions', mimeType: APP_JSON,
    description: "The root composition's transitions — { transition_id, composition_id, from_layer_id, to_layer_id, duration_us, extended_us, kind, direction? }, as transition edits answer. `?composition=<id>` for a Group's." },
  { uri: 'project://settings', name: 'Project settings', mimeType: APP_JSON,
    description: 'Every project setting: the preferences `set_project_settings` writes (auto_pair_audio_on_import, prefer_proxies, shot_review, pause_review in dBFS, one `proxy_override` at a time, read back as the `proxy_overrides` map), the player and history sizes it does not, `audio_roles` (role → { gain_db, muted, solo }, what set_role_gain / set_role_flags write) and `metadata` { name, created_at, modified_at, description }; modified_at moves on every recorded edit.' },
  { uri: 'effects://catalog', name: 'Effects catalog', mimeType: APP_JSON,
    description: 'Every effect kind `add_effect` takes — the visual kinds and the `audio.*` kinds — with each param\'s default and range (a unit or a sample region where it has one). The kinds are `add_effect`\'s enum, the params are `update_effect` keys and the `effects[<id>].params[<key>]` keyframe path.' },
  { uri: 'project://session', name: 'Work session', mimeType: APP_JSON,
    description: 'App-level, readable with no project open: `active` (the agent work session or null — owner client, connection, reason, started_at, checkpoint), recent `sessions`, `lock_reason` (the history lock), `project` ({ name, dir, trusted } of the open project, null on the start screen; trusted: whether the user trusts its folder on this computer, so its Motifs run), `recent_projects` ([{ name, path }]), `default_parent_folder` (where create_project puts a new one), `motifs` ({ missing, invalid, untrusted }: the Motifs of the open project that cannot render, each { motif_id, diagnostic }, an untrusted one with its revision; export refuses while a layer uses one, and only the user can trust the project, which lets every one run) and `fonts` ({ missing: [{ family, weight, italic, layer_ids }] }: font families the layers ask for that neither the project\'s Fonts/ folder nor this computer has, so another font draws instead; weight and italic are null for a Motif layer). Read it after AgentSessionBusy, or to find a project to open.' },
  { uri: 'project://taste', name: 'Taste', mimeType: APP_JSON,
    description: "The style tokens new layers take: the project's style (TASTE.md `extends`, else weftcut-default) merged with its TASTE.md overrides — { style: { name, hash, origin, pinned, pin_matches }, taste: { path, present }, roles, tokens, motifs (role → the style's example Motifs: ids, name, size, props_schema; use, fork or write your own in its vocabulary), provenance (token path → style | taste), prose, diagnostics, revision }. With no project open, the default style alone." },
  { uri: 'project://portability', name: 'Portability', mimeType: APP_JSON,
    description: "What the open project still needs from outside its folder, so a copy of the folder (Save As, a pack, a sync) plays the same on another computer: { portable, media: { outside, missing } (each { media_id, label, path }), motifs: { missing, invalid } (each { motif_id, diagnostic }) and untracked (folder names under Motifs/ that no layer places, left out of a copy), fonts: { excluded ([{ family, installed }], kept out of Fonts/ by the user in Settings > Project > Fonts), missing ([{ family, weight, italic, layer_ids }]) }, style: { outside } (the style TASTE.md extends when the folder lacks it) }. `portable` ignores untracked folders." },
  { uri: 'project://playhead', name: 'Playhead', mimeType: APP_JSON,
    description: 'Where the user is in the editor, read from it now: composition_id (the timeline holding the keyboard, the root or a Group), t_us and timecode on that composition\'s clock, playing, range ({ t_start_us, t_end_us } of the marked in/out, null when none), selection (selected layer ids) and under_playhead (the layers the playhead is over, as project://tracks envelopes with their track_id). Read it first when the user says "here", "now", "this part" or "this section". While playing, t_us is approximate.' },
  { uri: 'project://ui', name: 'Interface', mimeType: APP_JSON,
    description: "The editor's own controls, read from it now, for telling the user how to do something and for `show_walkthrough`: view (editor | agent; the agent view shows no timeline or tools), language, panels ([{ panel, label, visible }]), commands ([{ command, label, keys (the user's binding as displayed, null when none), button (one is on screen), menu (the menu listing it, null when none), panels? (where its key works; absent = anywhere) }]) and walkthrough (the last one: { state: showing | completed | dismissed, step, steps, client }, null when none was shown). Labels are in the app's language." },
  { uri: 'project://tacks', name: 'Tacks', mimeType: APP_JSON,
    description: 'Every review tack of this project opening, oldest first — { tack_id, author (agent | user), label, body, kind (null on the user\'s), status, range (as created), session_id, client, created_at, seen_at, replies [{ author, body, at, client, seen_at }] } plus what is derived now: composition_id, t_us, t_end_us (null only when its composition is gone), follows (the clip its range moves with), outdated (its range no longer plays what it did at creation, on any track), awaiting (whose move; null once closed) and for_you (the conversation is with your connection: you opened the tack or were first to answer the user\'s; a user tack nobody answered is every agent\'s). review (only on a tack the user opened from a changed range in Review: that range as it was then — class, t_start_us/t_end_us on its timeline, t_before_start_us/t_before_end_us where it was in the review baseline — and changes, what made it play differently: [{ id ("Layer:<id>"…), class, details, before_name }]; frozen at creation, so it names the edit the user meant even after later edits). status shows what the user resolved or dismissed. A user message with seen_at null is one the agent it is for had not read before this read; that agent\'s read marks it. `?composition=<id>` keeps the tacks placed there.' },
]

/** RFC 6570 templates for the parameterised resources. `{?composition}` is the
 *  form-style query: expand with a Group's id, or leave it out for the root. */
export const HOST_RESOURCE_TEMPLATES = [
  { uriTemplate: 'skill://weftcut/{+path}', name: 'Skill file', mimeType: 'text/markdown',
    description: 'A file of the weftcut skill, at the path SKILL.md names it relative to itself (`craft/rules.md`). This running version\'s copy; readable with no project open.' },
  { uriTemplate: 'project://layers/{id}', name: 'Layer', mimeType: APP_JSON,
    description: "One layer in full — layer_id, envelope, params (kind-specific, with every animated track), effects (effect_id, kind, enabled, params) — from whichever composition holds it. Key times are `local_t_us`, µs from the layer's start." },
  { uriTemplate: 'project://composition{?composition}', name: 'Composition settings', mimeType: APP_JSON,
    description: "A composition's settings by id (a Group's, from project://compositions); the root when the query is omitted." },
  { uriTemplate: 'project://tracks{?composition}', name: 'Tracks of a composition', mimeType: APP_JSON,
    description: "A composition's tracks with layer envelopes; the root when the query is omitted." },
  { uriTemplate: 'project://markers{?composition}', name: 'Markers of a composition', mimeType: APP_JSON,
    description: "A composition's markers — { marker_id, composition_id, t_us, t_end_us (null for a point), label, note, color, anchor }, as marker edits answer — sorted by t_us; the root when the query is omitted." },
  { uriTemplate: 'project://tacks{?composition}', name: 'Tacks of a composition', mimeType: APP_JSON,
    description: 'The review tacks placed in a composition; every tack of the project opening when the query is omitted.' },
  { uriTemplate: 'project://links{?composition}', name: 'Links of a composition', mimeType: APP_JSON,
    description: "A composition's links; the root when the query is omitted." },
  { uriTemplate: 'project://transitions{?composition}', name: 'Transitions of a composition', mimeType: APP_JSON,
    description: "A composition's transitions; the root when the query is omitted." },
  { uriTemplate: 'media://{id}', name: 'Media item', mimeType: APP_JSON,
    description: 'One pooled file as a short card — media_id, kind, label, path, path_rel, duration_us, size, has_audio, used_by (layer ids), resources (its sub-resources). resources/list names one per pooled file.' },
  { uriTemplate: 'media://{id}/thumbnail', name: 'Media thumbnail', mimeType: 'image/jpeg',
    description: 'The middle frame of a media item as JPEG (base64 blob). 404 with a hint until the derivative exists.' },
  { uriTemplate: 'media://{id}/frame/{src_us}', name: 'Media frame', mimeType: 'image/jpeg',
    description: 'One frame of a media item at a source time in µs, as JPEG (base64 blob); decoded on demand and cached.' },
  { uriTemplate: 'media://{id}/waveform', name: 'Media waveform', mimeType: 'application/octet-stream',
    description: 'The audio peaks file of a media item (binary, base64). 404 with a hint until generated.' },
  { uriTemplate: 'media://{id}/analysis', name: 'Media shot analysis', mimeType: APP_JSON,
    description: 'The deterministic shot report of a media item — { media_id, shots, cut_scores } in analyze_clips\' `src_*` shape, whole source — computed on a miss, shared with analyze_clips.' },
  { uriTemplate: 'media://{id}/description', name: 'Media scene descriptions', mimeType: APP_JSON,
    description: 'Cached scene descriptions of a media item under the app\'s current view — { covered_ranges, segments: [{ src_start_us, src_end_us, text, tags }], summaries }, source µs; 404 until describe_clip has run.' },
  { uriTemplate: 'media://{id}/shot-description', name: 'Media shot descriptions', mimeType: APP_JSON,
    description: 'Cached individual shot descriptions — { covered_ranges, segments }; 404 until describe_clip with purpose shot has run. Separate from clip content descriptions.' },
]

/** One `media://{id}` entry per pooled file, named by its label or file name,
 *  so a client that offers resources at its prompt lists the project's media. */
export function mediaResourceDefs(pool: Record<string, MediaItem>): Array<{ uri: string; name: string; mimeType: string; description: string }> {
  return Object.values(pool).map((m) => ({
    uri: `media://${m.id}`, name: m.label ?? fileName(m.path_abs), mimeType: APP_JSON,
    description: `${m.kind} in the media pool: ${m.path_rel ?? m.path_abs}`,
  }))
}

function fileName(p: string): string {
  return p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1)
}
