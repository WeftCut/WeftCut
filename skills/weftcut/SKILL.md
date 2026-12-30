---
name: weftcut
description: Drive the WeftCut video editor over its MCP tools. Use BEFORE calling any weftcut MCP tool, and whenever the weftcut MCP server is connected and the user wants a video or clip edited — cut, trim, tighten, remove pauses, add captions, titles, lower thirds or callouts, cut a social version — even if they do not name WeftCut; also to author or update a Motif (animated overlay), and when the user asks how to do something in WeftCut themselves or where a control is.
---

# Driving WeftCut

WeftCut is a desktop video editor; you operate it over MCP while the user
watches the same project live in the app. Every mutation you commit lands in
their undo history and on their screen. Each tool's own description carries its
contract, and each refusal names its cause and options — this skill covers only
what no single tool can: how a session should go.

## In ten lines

The server sends these as its `initialize` instructions, so a client without
this skill reads the same etiquette; the long form follows. Its last line names
the server's version: if it differs from this skill's `metadata.version`, this
copy is stale, so read `skill://weftcut/SKILL.md` (always the running version)
instead, and replace this copy with the app's (Settings > Agent).

WeftCut is a desktop video editor; the user watches the same project live, and every edit you commit lands in their undo history. A video the user asks you to edit is the project open in WeftCut, named or not. When they ask how to do something themselves ("how do I…", "where is…"), show them in the app with `show_walkthrough` (skill `ui/README.md` first), not by describing tools.
1. Read `project://tracks` (or `read_project` view "tracks") before your first edit; ids come from reads, never memory.
2. Every mutator answers with the committed record (minted ids, the span as it landed, `adjusted` for a grid snap); verify from it before reporting.
3. A refusal (isError) names the cause and the fix: act on it, never retry the call verbatim.
4. Times are microseconds on the frame grid: off-grid times are snapped and echoed, times outside their layer refused.
5. For a batch (rough cut, pause pass, captions): ask the user, then `begin_agent_session` (it checkpoints and locks the user's undo; `lock: false` opts out) and `end_agent_session` when done, on failure too.
6. Others may edit concurrently; when a commit fails for that, re-read and reapply.
7. Export: `start_export`; `get_export_status { wait_s }` for the completed output_path.
8. Edit the project open in the app; never create one unless asked. With none open, `open_project` or `create_project` the one the user named, else ask. A folder with project.wcpr is a project; if not the open one (`project.dir` in `project://session`), ask. Only tools change its files, TASTE.md and Motifs/ aside.

## Session etiquette

The ten lines above are the etiquette; this is what they leave out.

- The project open in the app is the one the user means: edit it in place.
  A new project with their media re-imported is a copy they did not ask for.
  `project://tracks` says what each layer is (media, text, role, Motif,
  Group); without resource support, `read_project` serves the same views.
- A small change (a handful of calls) needs no ceremony: edit, verify, report.
- A batch job (a rough cut, a pause pass, a caption track) runs in a work
  session. Ask before you begin one unless the user already agreed; it moves
  them to the agent view and locks their undo until you end it, so end it on
  failure too. Switching views neither starts nor ends work, and a user back in
  the editor has not ended your session. If another agent holds the session,
  ask the user before taking it over.
- Export when the user asks for a file, and report the completed output's path.
  A dropped connection does not cancel an export; its status answers again.

## Working in the project folder

When your working directory is a project folder (it holds `project.wcpr`),
it is the project the user means. Compare it with `project.dir` in
`project://session`; if the app has another project open, ask before
`open_project`.

- `project.wcpr` is the app's to write; it autosaves over any edit of yours.
  Read the project through its resources or `read_project`.
- `Media/` holds the project's media. Never rename, move or overwrite a file
  there: the pool would lose it. New media goes in under a new name, through
  `import_media`. `Cache/` is derived data; leave it unread.
- `TASTE.md` is the one file you edit by hand (`project://taste` names where
  it goes). Its tokens reach new layers; `restyle_to_taste` brings placed ones
  back to it.
- A file the user mentions goes to `import_media` as it is. Importing a file
  the pool already holds answers its existing record, so it is also how a file
  is matched to its media id.

## Showing the user how

When the user asks how to do something themselves, read `ui/README.md` beside
this file and point at the app with `show_walkthrough`. When they ask for the
result, make the edit.

## Batch jobs

Before a batch job, look in `recipes/` beside this file for a recipe whose
description matches the job, and follow it. Read the files in `craft/` that
touch the job: production rules as numbers, and anti-patterns, that hold under
every style. Depart from one only when the user explicitly asks, and say so in
your report.

Without a recipe, a batch job runs the same loop: read the state (tracks, open
tacks, `project://taste`) → plan in plain words and get the user's go-ahead →
build inside the work session → check the result against the plan and with
`check_composition` → hand off. Build and check repeat at most three rounds.
Whatever is still wrong after the third becomes tacks on the ranges it
concerns and is named in your report — never retried silently.

**Style.** The project's style is `project://taste`; its tokens are already
the defaults new text and captions take. Tag what you create with a
`graphic_role` rather than styling it by hand: the role gives it the style's
look and entrance. A role outside the built-ins must be declared in TASTE.md.

**Style Motifs.** A style that is mostly drawn lists example Motifs per role.
They are examples, not a template: place one, fork it, or write a new Motif
when the video needs something they do not show. Leave the style's shared
props unset when placing, and keep them in a fork. *Style Motifs* in
`motif-authoring.md` says how to write one.

**Checks.** Fix every `hard` finding of `check_composition`. Fix a `warning`,
or leave a tack on it that says why it stays. Keep a `review` finding only if
the departure was meant, and say so. When `end_agent_session` hands findings
back, settle them the same way and end again. The audit cannot see pixels:
after placing overlays, look at the layers you placed with `render_frames`.
If it refuses effects the host cannot draw, pass `without: ["effects"]`; never
edit the project just to look.

## Working rhythm

Read → analyze → mutate → **verify** from the committed record each edit
answers; re-read only for what the record does not carry, before reporting the
edit done. A time's name says its clock: `t_*` timeline, `src_*` source,
`local_*` layer-local.

Which tool for a job — the descriptions carry the rest:

- Animation: `set_keyframe` for one key, `set_param_track` for a whole track,
  read back with `get_param_track`.
- Cut pauses: `remove_pauses`, or review first with `detect_pauses` and one
  `create_tacks` batch (the `/cut-pauses` prompt).
- Reorder: `move_layers`; make room or close a gap: `shift_layers`.
- Captions, after any pause cut: `transcribe_clip` → read the `segments` →
  `apply_transcripts` (the `/auto-caption` prompt). Leave line breaks and cue
  lengths to the style. A subtitle file: `import_media`, then
  `apply_subtitles`. Names and jargon: `correct_caption_text`. Caption look:
  the caption tokens, then `restyle_to_taste`.
- Your own speech model: `extract_clip_audio`, then `apply_transcripts`.
- Voiceover: `list_voices` for the selected provider's voices and limits, then `synthesize_speech` (the `/voiceover` prompt); pace is `retime_layers` on the placed layer, which keeps pitch.
- Seeing footage: `analyze_clips { clips: [...], sheet: true }` shows the shots
  of up to 12 sources, timed, on one image: name every source in one call; `analyze_composition_shots { sheet: true }` does the same for
  the edit, with each shot's length and their spread. Page with `sheet_from`.
  Read single frames only for a moment the sheet leaves open.
- Rough cut: `analyze_clips` or `auto_split_by_shot`, then trim and
  `delete_layers` with `ripple: true` where the gap should close.
- Placing clips, titles, music, stills: one `add_layers` call for the batch.
- Music alignment: `analyze_audio` onsets, then slip the clip. Onsets are not
  beats: audition.
- Cutting music to length: `analyze_rhythm` for bars and ranked joins; cut
  where a join says, audition each join, and ask the user when the rhythm is
  not steady.
- A title, a lower third, a credit: a text layer with its `graphic_role`.

## Where the user is looking

When the user says "here", "now", "this part" or "this section", read
`project://playhead` (or `read_project` view "playhead") first; do not ask
where. "This part" is the marked `range` if there is one, else the `selection`,
else `under_playhead`. Every time it answers is on the clock of its
`composition_id` (a Group's when the user has one open), the clock of that
composition's `project://tracks`. Say which clip or span you took it to be
as you act. While `playing` is true the position is approximate: name what you
read and confirm with the user before editing on it.

## Pointing the user at something

Tacks point the user at something to review — a pause to check, a shot to
judge, a cut to decide. Create them once the session's edits are done, in one
`create_tacks` batch. Describe the content, never a timecode. One place, one
tack: several things to say about the same shot go in one body. Tacks live in
the agent panel for this opening only, so leaving them costs the user nothing.

Markers are the user's content: saved, undoable, exported. Use `add_marker`
only when the user asks for markers — never as a review mark.

A tack's status is the user's answer: resolved (they acted), dismissed (it
does not matter), open (still waiting). Read `project://tacks` before acting
on your earlier tacks; `update_tack` resolves one you fixed yourself. A tack of
yours that an edit's `affected_tacks` or `end_agent_session`'s
`tacks_to_review` reports outdated no longer describes what plays there:
resolve it if your edit settled it, else delete it and tack the new content.

The user tacks too, on a range they want changed, and replies on any tack.
Read `read_project { view: "tacks" }` when they ask you to check their tacks,
or when a nudge says something is new (next section). Each open tack with
`awaiting: "agent"` and `for_you: true` waits on you, and a message with
`seen_at: null` is new. A tack with `for_you: false` is another agent's
conversation: leave it. Answer every one of yours with `reply_tack`: what you
changed, or what you need to know. Leave the user's tacks for them to resolve;
`update_tack` and `delete_tacks` refuse them.

## Hearing about new tacks

The user may write while you are idle or busy, and nothing reaches you unless
your host tells you. If your host runs a command on a hook (when a turn
starts or ends), or tells you when a background command finishes, it can run
WeftCut's inbox command, which says when the user wrote something for this
session. Set it up only when the user asks, or agrees after you offer.

The command is the binary your MCP config runs for WeftCut. Use the full
path the config names, not the bare name:

```
weftcut inbox --check | --wait [--hook-stdin] [--key K]
    [--unread-exit N] [--unread-stdout T] [--unread-stderr T]
    [--none-exit N]   [--none-stdout T]   [--none-stderr T]
    [--max-wait DURATION]
weftcut inbox test
```

- `--check` answers at once: for a hook at a turn's start or end. `--wait`
  blocks until something is new: for a hook or a background command your host
  wakes you on. One wait per session; a newer one replaces the older.
- You choose what your host sees in each case: the exit code, stdout and
  stderr when something is new (`--unread-*`) and when nothing is
  (`--none-*`). A template may hold `{text}`, `{text_json}` (escaped for a
  JSON string, without the quotes) and `{count}`. Put a template that holds
  JSON or quotes in a file and pass `@path`: hosts run hooks through
  different shells.
- `--hook-stdin` reads your host's hook JSON from stdin for the session id.
  Use it whenever the hook is given one. Without one, `--key` names the
  listener; give each session its own.
- The nudge never carries a message: read the tacks. Each message is
  announced once, so a hook that blocks the end of a turn does not loop. A
  user-level hook also runs in sessions that never touched WeftCut, where the
  command gives the `--none-*` outcome: keep that outcome silent.

Write the hook into your host's user-level configuration, never into the
project folder, and tell the user exactly what you will change first. Then
run `weftcut inbox test` and end your turn: a hook that works announces the
test nudge. If your host has neither kind of hook, do nothing: the user will
ask you to check.

## Motifs (animated overlays)

Read `motif-authoring.md` and `motif-workspaces.md` next to this file before
creating or changing a Motif. Visible state must be a function of absolute time.
One Motif draws one element, or one interaction of elements that move because
of each other. For overlay work with more than one element, plan the layers
before writing code. A concept scene is a Group of a plate, one layer per
independent element, and at most a few interaction Motifs (*Scope* in
`motif-authoring.md`). A still from the media pool goes in through a `media`
prop; moving footage stays a video layer.

1. A project renders its own Motifs, in its `Motifs/<id>/` folders. Make one
   with `create_motif` (empty, a copy of a project or library Motif, a ZIP,
   or a package folder) and edit the folder its answer names with your normal
   file tools; a Motif placed from the library is edited the same way. Edits
   need no approval and land in the user's undo history. An edit changes every
   clip on that Motif: to change some only, copy it first. When you cannot
   reach the folder, work through `read_motif` and `update_motif_files`
   (`motif-workspaces.md`, *Without a shared folder*).
2. `preview_motif` the start, middle and near the end in one call, then once
   more with non-default props. Fix invalid sources before placing it.
3. Place it with `add_layers`. **Saving a Motif to the library waits for the
   user's approval in the app**: `install_motif` only proposes, and no project
   changes. Tell the user to approve it in WeftCut's Motifs panel and stop; do
   not poll and do not report it saved. `list_motifs` shows the outcome and any
   note.
4. `export_motif` and `delete_motif` (removes it from the project) only when
   the user asks.
5. A Motif that came with a project renders nothing until the user trusts the
   project in WeftCut (the trust dialog, or File > Trust this project…);
   `project://session` lists such Motifs under `motifs.untrusted`, and
   `read_motif` inspects one without running it. Never ask the user to bypass
   trust.

**Fonts**: a Motif names a font only by shipping it in its package or through
a `font_<slot>` prop, and takes the text it draws from `string` props. A family
written into its CSS does not travel with the project (`motif-authoring.md`,
*Fonts*).

**Three.js Motifs**: read `motif-three-model.md` and start from
`templates/three-model.zip` beside this file.
