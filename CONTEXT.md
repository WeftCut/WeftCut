# WeftCut

WeftCut is an Electron + napi-rs desktop video editor. This file is the
project's glossary: the canonical word for each domain concept, what it means,
and the words to avoid. Data shapes live in [`docs/data-model.md`](docs/data-model.md),
behavior in [`docs/features.md`](docs/features.md), decisions in [`docs/adr/`](docs/adr/).

**Model word vs UI word.** Several model words never appear in UI copy; where
they differ, the entry gives the UI word as en-US / zh-CN.

## Export

**Export preset**:
A named set of portable output parameters, available across projects. Applying
one copies its values; later preset edits do not change a project. Built-ins
are read-only; personal presets live in app settings. See [export.md](docs/export.md#export-presets).

**Export job**:
One app-session task that produces a rendered file, shared by the UI and MCP.
It holds the project edit lock while it runs; a disconnected agent can
reconnect to it.

**Export fault**:
Why an export job failed or was refused: one kind from a closed set, the ids
it is about, and the lower layer's words kept for reading. The agent's record
says it in English with the calls that fix it; the panel says it in the UI
language. See [ADR 0192](docs/adr/0192-an-export-failure-names-its-kind-its-subjects-and-the-call-that-fixes-it.md).
_Avoid_: export error, export block.

**Start gate**:
The checks every export start passes, from the UI or an agent, before any
heavy work: the request first, refused alone; then the export faults that
are cheap to find, refused together. Heavier faults are found by the running
export. See [ADR 0192](docs/adr/0192-an-export-failure-names-its-kind-its-subjects-and-the-call-that-fixes-it.md) §3.
_Avoid_: preflight (the export's memory admission step), check_export.

**Finalization**:
Finishing an encoded export: muxing and publishing. A failed finalization can
be retried without re-encoding.

**Publication**:
The atomic step that makes a finished export visible at its final path. The
reported filename is the one publication used.

## Time remapping

**Time base**:
Which clock a time reads: the timeline (`t_*`, the owning composition's
clock), the source (`src_*`, the media file's own time) or the layer
(`local_*`, from its `t_start_us`). Every MCP time name carries its base; a
bare `_us` / `_s` is a duration. A source-time answer for a layer carries that
layer's **mapping** (`t_start_us`, `src_in_us`, `rate`, `source_phase`).
_Avoid_: absolute time (absolute on which clock?)

**Time remapping**:
The relationship between a clip's local time and its content's own time: a
constant rate over the selected content range. A clip's own animation keeps its
own local time.
_Avoid_: speed effect, transform animation

**Retime**:
An edit that changes the timeline duration of a selected content range,
keeping the range and scaling the clip's own keys. Requested as a rate or a
target duration. See ADR 0092.
_Avoid_: trim (changes the range), move (changes placement)

## Decode routing

**Decode Route**:
The persisted per-source answer to where preview and export read pixels from:
Bypass, DirectExport or Proxied. Distinct from *readiness* (whether the named
file exists yet).
_Avoid_: proxy plan, proxy mode, routing flags

**Bypass**: preview and export both read the original; no proxy is made.
_Avoid_: direct, no-proxy

**DirectExport**: export reads the original, preview reads a Quick proxy.
_Avoid_: original-export

**Proxied**: preview reads a Quick proxy, export reads an Export master.
_Avoid_: full-proxy, transcoded

**Quick proxy**:
A small short-GOP scrub copy of a source; a preview source only.
_Avoid_: preview proxy, proxy (unqualified)

**Export master**:
A source-resolution copy WebCodecs can decode; an export source only.
_Avoid_: full proxy, proxy (unqualified)

**Decode engine**:
The runtime overlay that resolves, per source, an engine (Standard or Lite)
and a source (original or proxy) from the decode-engine setting, the
Capability cache and the Decode Route. Preview re-resolves each session;
export resolves once at start and never mid-run. Only the user's intent
persists, never a resolution. See ADR 0030, ADR 0033.
_Avoid_: decode route (the persisted truth), tier, preset

**Standard engine**:
The FFmpeg engine (setting `ffmpeg`); decodes any original, choosing a
hardware or software lane privately. Needs the optional native-decode component.
_Avoid_: native engine, ffmpeg lane

**Lite engine**:
The WebCodecs engine (setting `webcodecs`); the always-present floor.
_Avoid_: webcodecs lane, browser decoder

**Automatic**:
The default setting (`auto`): Standard when its component is loaded and has
not failed for the source, else Lite. A resolution rule, not an engine.
_Avoid_: auto engine

**Unsupported**:
The resolution state when the chosen engine cannot decode the chosen source.
Shown as a placeholder card with *Switch to Standard*; never a silent proxy swap.
_Avoid_: unplayable, black frame, fallback

**Capability cache**:
Machine-level probe verdicts per decode lane and format class, persisted by
main and wiped when the measuring environment (ffmpeg build, GPU/driver)
changes. A property of the machine, never of a project.
_Avoid_: session bridge, decode memo

**Session bridge** (retiring):
The per-session memo of whether WebCodecs decoded a source's original, which
the Decode engine still consults. Not the Capability cache.
_Avoid_: decode memo, probe cache

**Frame carrier**:
How a decoded frame crosses from the main process to its consumer. There are
two: *bytes* (an owned buffer the consumer hands back by lease) and *slots* (a
pooled shared texture named by slot and generation, read and then released).
Preview, export decode and Motif each keep their own driver and share the
carriers. See ADR 0179.
_Avoid_: lane (a decode lane picks the decoder, not the transport), channel, transport (unqualified)

**Media actionability**:
Whether a source can be placed now, given an available source and the current
Decode engine resolution. Independent of copy and optimization progress. See [preview.md](docs/preview.md#actionability).

**Workspace copy**:
The import's copy of a source into the project's `Media/` folder. A file
already under `Media/` is recorded in place; a file the pool already holds (by
identity or bytes) is never imported twice. See ADR 0151, ADR 0153.
_Avoid_: managed media, consolidate

## Transitions

**Transition direction**:
The **motion** direction of a Wipe or Slide, never the reveal side: *Wipe
left* sweeps right-to-left; *Slide left* enters from the right. This is the
wire meaning. See ADR 0035.
_Avoid_: reveal side, wipe from, source edge

**Overlap placement**:
The default arrangement of `add_transition`: the incoming layer moves left by
the duration so both participants play exactly their trimmed ranges; the
user's cut is untouched. It moves together with every layer its links and
outgoing transitions join to it; nothing else moves. Resizing or removing the
transition later moves the incoming layer with the same layers. See ADR 0048.
_Avoid_: start-at-cut, auto-extend, silent extend fallback

**extended_us / borrowed handle**:
Per-transition µs borrowed from the outgoing tail; `0` = pure placement. The
outgoing layer's cut end is always `t_end_us − extended_us`, and removal
inverts by it; a layer that holds nothing but the handle goes with it. See
ADR 0048.
_Avoid_: placement enum, extend flag

**Audio transition**:
A transition between two Audio layers on one track: an equal-power crossfade
over their overlap. Added with a visual transition when linked audio meets at
the same cut, or on its own; it never moves picture. See ADR 0177.
_Avoid_: linked crossfade, audio follow; audio fade (that is per layer)

## Transform

**Position**:
The transform anchor's location in composition pixels (schema v4). XY and
Path animation both describe it; scale and rotation hold it fixed. See ADR 0112.
_Avoid_: top-left position

**Transform anchor**:
The normalized pivot within the source or Text box, default (0.5, 0.5).
Distinct from a tab Anchor and an anchored marker.

**Crop**:
The retained rectangle of a VideoClip, in normalized source coordinates before
the transform. Changes visibility only; null keeps the whole source. See
[features.md](docs/features.md#rectangular-video-crop).
_Avoid_: trim (time), resize (dimensions)

**Linked scale**:
A layer state (`Transform.scale_linked`) where the two scale tracks are edited
as one "Scale": a write to one axis writes both, in the UI and over MCP
(`update_layer_params { scale_linked }` sets it). Not a keyframe mode; any
write that diverges the pair clears it.
_Avoid_: uniform-scale mode, scale lock

## Keyframes

**Tangent**:
One side of a key's shape, `out` or `in`, as a point in its segment's unit
square plus a mode. `in` is stored as the cubic's own control point, never
mirrored. Read only by a Spline segment. See ADR 0058.
_Avoid_: handle (the drawn thing), influence, velocity

**Auto**:
The tangent mode whose numbers are solved (clamped monotone) when the track is
written; the other mode is **Free**. `update_keyframe { smooth: true }` means set Auto.
_Avoid_: smooth as a mode, auto-bezier

**Continuity**:
Whether a key's two sides share one slope (Smooth) or not (Broken); maintained
by the authoring layer, not enforced. Meaningful only between Spline segments.
_Avoid_: tangent lock, linked handles

**Segment**:
The span between two adjacent keys, with its class stored on the LEFT key:
Spline, Hold, Linear, Elastic or Bounce. A named preset is a Spline with known
tangents, not a class.
_Avoid_: interpolation as the stored thing, easing type; a layer a split produced

**Easing**:
The shape one argument writes onto one segment: a named preset or a raw kind
(Hold, Linear, Bezier, Elastic, Bounce). On a key it eases the segment leaving
that key — on the last key, the one arriving at it — so keys written in time
order each carry the move into them; a lone key has no segment and refuses one.
Stored as the segment class plus tangents, never as itself.
_Avoid_: interp, interpolation (the argument)

**Extrapolation**:
What a track does outside its first and last key (`extrapolate { before, after }`):
Hold (default), Loop, PingPong, Offset or Continue. A single key never extrapolates.
_Avoid_: cycle as the umbrella, repeat, clamp (that is Hold)

## Text box

**Text box**:
The rectangle a Text layer lays out in (`TextParams.box_w`/`box_h`). It lays
out and never magnifies; magnification is `scale`. See ADR 0049.
_Avoid_: text frame, bounding box, text bounds (the measured glyphs)

**Resize mode**:
Auto width, Auto height or Fixed, read off which box fields are set; never stored.
_Avoid_: resize enum, auto-size flag

**Shrink-to-fit**:
Fixed's answer to overrun: the largest font size that fits, with outline,
shadow, leading and tracking scaled alike. Derived at render, floored at 8 px,
never written back.
_Avoid_: auto-fit, effective font size (the derived number)

## Track placement

**Layer**:
One placed item in a track (`Track.layers`), with a kind: video, audio, image,
text, color, motif, group — the `kind`s `add_layers` places. The model word. UI
word: clip / 片段, never *layer* or 图层.
_Avoid_: layer / 图层 in UI strings; item, element, object

**Auto-pair**:
A video layer placed with its source's audio as a linked dialogue Audio layer
on the same track, in the same commit (`auto_pair_audio_on_import`; per call,
`add_layers` `audio: "linked" | "none"`).
_Avoid_: auto-link

**Track**:
The kind-agnostic container of layers (`Project.tracks`, bottom of z-stack
first). Tracks appear and disappear around placement; the user does not
provision them. See [data-model.md](docs/data-model.md#track).
_Avoid_: channel, timeline row (that is the lane)

**Lane**:
A track's rendered row in the timeline (`TrackLane.tsx`): the presentation,
not the object. Unrelated to a decode lane.
_Avoid_: lane as a synonym for track in model prose

**Reserved skeleton**:
The role-stamped tracks every project has: A roll, B roll and their audio-role
tracks. Never removed by cleanup. A `role` is what puts a track in it.
_Avoid_: default tracks, system tracks

**Track display**:
The app-level filter over shown lanes (`display_mode`): **A/B Roll** (default,
role-stamped tracks only) or **All Tracks** / 全轨显示.
_Avoid_: Show All, AB mode

**Transient**:
`Track.transient`, meaning *not in the reserved skeleton* (`transient == (role is None)`).
It marks a track eligible for cleanup, not temporary.
_Avoid_: temporary track, scratch track

**Derived name**:
A track's display name when it stores none: from its role, else a positional
number. Computed in the renderer (`trackName.ts`), never stored.
_Avoid_: auto label, default label

**Cleanup**:
With **Automatically delete empty tracks** / 自动删除空轨道 on (default), a
transient unlocked track is removed when an edit empties it. Never a sweep.
_Avoid_: prune (the function), garbage collection

**Marker lane**:
The reserved row between the ruler and the drop strip that shows markers
(`MarkerLane.tsx`). Part of the ruler family, not a Lane; not a scrub surface.
UI word: Markers / 标记 (header), marker lane / 标记轨.
_Avoid_: marker track, ruler markers, marker strip

**Drop strip**:
The reserved row above the top lane that turns a drag into a new track. Its
space is held even when idle.
_Avoid_: add-track row, ghost lane, phantom track

**Time mark**:
A vertical line that marks a time on the timeline: the playhead, the snap guide,
the blade mark, the ends of a tack's range. Its left edge is at the time's x
and it draws into the frame that begins there, so marks at one time coincide.
Its box sits on whole device pixels (`timeMarkBoxPx`), so a mark keeps one
weight wherever it moves at a fractional display scale. All draw in one
overlay (`TimeMarkOverlay.tsx`). The playhead crosses the ruler as its scrub
handle, and the ends of a range an `N` drag is drawing cross it too. The
others start at the ruler's bottom edge, save the stem of a timecode flag
(`TimeMarkFlag`) up into the ruler's label band. A glyph that marks a point
in time (the playhead's head, a cut's ▼ through `timeMarkGlyphLeftPx`) is
centred on the mark's box, not on the time's x, so it sits on the frame that
begins there; every other point mark (a marker's stem, a point on the mini
timeline or a range scrubber) keeps the same left edge.
_Avoid_: cursor line, indicator

**Marquee**:
A box dragged from blank timeline space. The surface it starts on decides what
it selects (clips or keyframes), never its extent or a modifier. See
[features.md](docs/features.md#timeline-selection).
_Avoid_: lasso, rubber band

**Raise**:
Moving clips onto a fresh track at the top of the z-stack
(`move_layers_to_new_track`; drop strip or *Move to a new track*). One undo.
_Avoid_: promote, bring to front, restack

**Restack**:
Anchored z-reorder of one visual layer: `restack_layer(layer, above|below anchor)`,
used by the Playhead Panel. Anchors are layer or track identities, never
indices. Contract in [data-model.md](docs/data-model.md).
_Avoid_: raise (spawn-at-top), reorder tracks

**Playhead Panel**:
The A/B Roll context Panel (kind id `playhead`). *Now playing* is the visual
stack under the playhead and the only section that restacks; *Nearby* lists
hidden clips within ±Δ (`delta_window_us`).
_Avoid_: Nearby Panel (Nearby is one section), playhead (bare: the transport position)

**Spawn**:
The `PlacementValidity` verdict *no track can take this, so make one*, beside
valid, collision and locked; ranked below collision.
_Avoid_: auto-create, overflow

**Ripple delete**:
Delete that also closes what it vacated (*Ripple delete* / 波纹删除,
`Shift+Delete`; bare `Delete` lifts). The **hole** is a deleted layer's
footprint on its own track; later layers on every track move left by the holes
ahead of them. See [features.md](docs/features.md#ripple-delete).
_Avoid_: ripple trim, implicit ripple

**Delete start / Delete end**:
Ripple delete of the part of a clip before or after the playhead (*Delete start
to playhead* / 删除开头至播放头, `Q`; *Delete end from playhead* / 删除播放头至结尾,
`W`): a split there and a ripple delete of one side, one undo. The part left is
the same clip. See [features.md](docs/features.md#delete-start-or-end).
_Avoid_: ripple trim, trim to playhead (a trim leaves the hole open)

**Gap**:
The empty span on one track between two layer boundaries (or time 0 and a
layer). Trailing space is not a gap. Selectable; its `Delete` closes it via
ripple. UI word: Gap / 间隙; history *Closed gap* / 闭合间隙.
_Avoid_: hole (ripple's per-layer measure), blank space / 空白

**Insert move**:
A move that closes the moved set's span behind it and opens room at its
landing, on every track — a ripple delete and a ripple insert in one edit
(`move_layers { insert: true }`, agents only). The landing is read on the
closed timeline: where the set starts afterwards.
_Avoid_: ripple move (the trim), overwrite move, swap

**Slip**:
Moving a clip's source window under a fixed span: the span and the window's
length stay, what plays changes (`src_in_us` on VideoClip, Audio, Motif and
Group). Distinct from a trim (changes the span) and a retime (changes the rate).
_Avoid_: slide (moves the span), offset, source shift

**Repoint**:
Pointing a VideoClip, ImageOverlay or Audio layer at another media item while
the layer keeps its span, source window, transform, effects and role
(`update_layer_params { media_id }`). Link members playing the same old item
move with it; a shorter item or one of the wrong kind is refused, never
clamped (ADR 0192). Distinct from a relink, where `import_media` of the same
bytes finds a moved file for the same item.
_Avoid_: replace, swap media, relink (the same item found again)

## Markers

**Free marker**:
A marker with `anchor: null`: it marks the composition's own time and no edit
re-times it. The default.
_Avoid_: sequence marker, timeline marker, unanchored

**Anchored marker**:
A marker with `{ layer, src_us }`; its stored `t_us` is derived from the layer
on every commit, so it follows the clip and leaves with it. One field on the
one marker, not a second kind. UI word: Anchored / 已锚定.
_Avoid_: clip marker, pinned marker; tab **Anchor**

**Hibernating**:
An anchored marker whose `src_us` is outside its layer's source window: kept,
not painted, revived when the window covers it. Derived, never stored. UI word:
Hibernating / 休眠中.
_Avoid_: lost, orphaned, dangling

**Detach / attach**:
The explicit operations that clear and set a marker's anchor; never implicit.
UI words: Attach to clip / 锚定到片段, Detach / 解除锚定.
_Avoid_: orphan, unlink, unpin; link (that is between layers)

**Pause**:
A stretch of an Audio layer's played audio whose peak stays under the
threshold (dBFS) for the minimum length, read from the peaks of what plays. A
VideoClip delegates to its linked Audio — the **audio subject** rule that
transcription and audio extraction share. UI word: Pauses / 停顿.
See [features.md](docs/features.md#pauses).
_Avoid_: silence / 静默, 静音 (mute), gap, dead air

**Pause mark**:
An amber anchored region marker per pause, written by **Mark pauses** /
标记停顿; changes no timing. **Remove pauses** (`remove_pauses`) cuts them out.
_Avoid_: pause region as a marker kind, cut pauses (for the mark)

## Shots

**Shot**:
The span of one source between two accepted boundaries, in source time. Shot
reports belong to a source; applying (split, mark) belongs to a layer. UI word:
Shot / 镜头.
_Avoid_: scene, segment, clip

**Composition shot**:
A stretch of a composition where one picture plays: one shot of one source on
the topmost picture layer, a still, a Group, or a gap. It ends at a cut between
layers or at a shot boundary inside the clip on top. Timeline time; answered by
`analyze_composition_shots`. UI word: 成片镜头.
_Avoid_: shot (unqualified, which is a source's), scene, beat

**Shot sheet**:
One labelled image of shots' frames, the shot and its start and length above
each (`analyze_clips { sheet }`, `analyze_composition_shots { sheet }`), so a reader
sees every shot at once.
_Avoid_: contact sheet for `render_frames`' composited stills, storyboard

**Candidate cut**:
One `cut_scores` entry: a source time whose frame-change score exceeded the
floor. A threshold decides which become **shot cuts** / 镜头切点.
_Avoid_: cut (an edit), scene change, keyframe (`src_keyframe_us` is a cover frame)

**Floor scan**:
The one cached detection pass per source at `FLOOR_SENSITIVITY` (0.05); every
higher threshold derives from it. Warmed by *Analyze shots* / 分析镜头. See ADR 0057.
_Avoid_: analysis (`analyze_clips` is a different report), rescan

**Reduce**:
The pure Rust re-derivation of a shot list from a floor scan at a threshold and
minimum length; never re-implemented in TypeScript.
_Avoid_: filter, re-detect, refine

**Span measurement**:
The opt-in three-frame sample giving a shot span brightness, motion, sharpness
and flags; cached by span, not by detection parameters. UI word: Measure shots / 测量镜头.
_Avoid_: stats pass (in UI copy), re-measure

**Canonical cut list**:
The one list of source boundaries an apply verb consumes (detected or
reviewed), mapped and frame-snapped once, so split and mark land on the same frames.
_Avoid_: cut points, split points, detected cuts

**Threshold**:
The score a candidate must exceed. Stored as `sensitivity`, which reads
backwards (higher = fewer cuts), so no control is labelled with it.
_Avoid_: sensitivity in UI copy, granularity (minimum shot length)

## Inference models

**Model profile**:
A named speech, video-understanding or voiceover model plus the configuration
to run it. Replacing weights or an endpoint makes an independent custom
profile; voiceover has built-in profiles only. Credentials stay outside it.
_Avoid_: engine as the user's selection, automatic model

**Voiceover provider**:
The service that speaks a voiceover script, selected in Settings → Voiceover:
OpenAI, ElevenLabs (with the model chosen there), or None. It declares its
model, voices, character cap and output format; nothing above it keeps them.
A key saved for transcription never selects one. See [ADR 0184](docs/adr/0184-voiceover-runs-on-a-selected-provider.md).
_Avoid_: TTS engine, voice as a synonym for provider

**Model preparation**:
Installing a profile's files and validating it with a small inference; only
success makes it current. A model is never silently replaced by another.
_Avoid_: download as a synonym for activation, silent model fallback

## Descriptions

**Description**:
What a video-understanding model said about a stretch of one source: segments
with prose and tags, cached per source, Description purpose and Description
view. Each describe call is a **run**; newer runs win where they overlap.
Read-only: never reviewed or edited. UI word: Describe clip content /
描述片段内容; none reads Not described / 未描述.
_Avoid_: caption, subtitle, transcript; scene description in UI copy (`SceneDescription` in Rust)

**Clip summary**:
Two to four sentences over a whole clip-content run longer than one request;
leads the Shots Panel's clip-content section. Cleared on re-describe. See
[mcp.md](docs/mcp.md#video-understanding-optional-user-supplied).
_Avoid_: description (the segments), synopsis

**Description view**:
The five inputs that key a cached description: engine, model, sampling rate,
focus, interface language. Changing one reads another view; nothing is deleted.
_Avoid_: default view, baseline

**Description purpose**:
What a description answers: clip content (`clip`) or individual-shot
identification (`shot`). Purposes have separate caches, jobs and progress and
never satisfy each other. See [mcp.md](docs/mcp.md#video-understanding-optional-user-supplied).

## Links and Groups

**Link**:
A flat set of two or more layers in one composition whose move, trim, split and
inspector retime fan out to every member (`Project.links`; a layer in at most one). No bounds,
no rendering. UI word: Link / 链接. See ADR 0052.
_Avoid_: group, bundle, pair

**Group**:
A composition placed as one layer in another (AE precomp, Premiere nest). Has
bounds, a duration and its own timeline Panel; renders. UI word: Group / 组.
_Avoid_: group for a link; nest, compound, precomp in UI copy

**Composition**:
A timeline: settings, tracks, markers, transitions, links. The root and every
Group share one shape. No UI word: the root is "the timeline", others are Groups.
_Avoid_: sub-composition, sequence, nested timeline; composition / 合成 in UI copy

**Root composition**:
The composition export renders and a project opens on (`Project.root_id`).
_Avoid_: main composition, master sequence

**Group layer**:
The layer a Group occupies in its parent; its source is a composition. On
screen: the Group clip.
_Avoid_: nested clip, comp layer

**Pre-compose**:
The verb that turns a selection into a Group in place (`Mod+G`; Ungroup is
`Mod+Shift+G`). UI word: Group / 编组.
_Avoid_: nest, compound, precomp in UI copy; group (bare: the noun)

**Ungroup**:
Expanding a Group layer back into its members in place; the inverse of
Pre-compose, not dissolving a link. UI word: Ungroup / 解组.
_Avoid_: unlink, decompose, flatten

**Orphan**:
A composition no Group layer references (`ref_count === 0`). Legal; shown
dimmed in the media pool, its only removal surface. The root is never one. UI
word: isolated / 已孤立.
_Avoid_: dangling composition, leaked comp, unused Group

**Render target**:
The composition the Preview Panel draws: *follow focus* (default) or one fixed
composition. A preview choice, not a tab property. UI word: What the preview
shows / 预览内容.
_Avoid_: pinned comp, active composition

**Anchor**:
The `CompositionRef` a timeline tab was entered through, fixing where its
moment sits in the film when a Group is placed more than once. UI word: Switch
instance / 切换实例.
_Avoid_: path, breadcrumb, parent

**Moment**:
The single editor time, held in root time and read in each composition's own
coordinates. Session state. UI word: Current time / 当前时间. See ADR 0053.
_Avoid_: playhead (the line drawn for it), global time

**Link override**:
A session toggle under which every gesture acts as if `escape_link` were set:
linked clips edit alone without unlinking. UI word: Link override / 忽略链接.
_Avoid_: unlink mode, solo edit

## Position animation

See ADR 0060.

**XY mode**: Position authored as independent X and Y animation.
_Avoid_: pathless mode, simple mode

**Path mode**: Position authored as a spatial route plus a progress animation along it.
_Avoid_: linked XY, vector keyframes

**Motion path**: The spatial route a layer's Position follows, independent of timing.
_Avoid_: trajectory (observed motion), timing curve

**Path progress**: Distance along the motion path as a fraction of its length; its animation sets timing.
_Avoid_: node index, speed

**Position baking**: Explicit conversion of motion to XY keys at chosen samples; approximate between them.
_Avoid_: lossless conversion, unlinking

**Editable position conversion**:
The default Path → XY conversion: curves fitted within a pixel-error target,
sparse keys at motion changes. Frame baking is the explicit alternative.
_Avoid_: exact conversion, one key per sample

**Spatial node mode**: Corner, Smooth or Auto handles on a path node; spatial, not temporal easing.
_Avoid_: keyframe easing, interpolation mode (unqualified)

**Shape-preserving insertion**: Adding a path node by subdividing a segment without changing the route or progress.
_Avoid_: append point, re-smoothing

## Motifs

**Motif**:
A parameterized, time-varying overlay authored as a web page (manifest island +
`index.html`), served over `motif:` and captured frame by frame under a
harness-owned clock. Placed, it is a `Motif` layer whose props are its whole
state. One Motif draws one element ([motif-authoring.md](docs/motif-authoring.md#scope-one-element-or-one-interaction)).
See [motifs.md](docs/motifs.md), ADR 0017.
_Avoid_: template, overlay, animation preset

**Project Motif**: A Motif a project renders: its own folder `Motifs/<id>/`, named in the project's
Motif table. Placing a library Motif copies it in; agents and the user edit it in place, without
approval, and each new revision is an edit in the undo history. A project renders nothing else. See
ADR 0173, [motif-workspaces.md](docs/motif-workspaces.md).
_Avoid_: Motif draft, working copy, linked directory, local Motif

**Motif table**: The `motifs` map in `project.wcpr`: for each project Motif id, its lineage, the
revision the project last recorded for its folder, and the library version it was copied from.
Recorded state; a Motif layer must name an entry.
_Avoid_: Motif manifest (the package's own), catalog (what `list_motifs` answers)

**Motif library**: The app-wide Motifs a project places from and saves to: built-ins and installed
Motifs. Never rendered from directly; placing copies. UI group: *Library*, beside *This project*.
_Avoid_: Motif store (the code's class), global Motifs

**Motif revision**: The content hash of a complete validated package; stale writes are rejected by it.

**Motif lineage**: Which Motif a package is a version of: an app-minted uid apart from its id. A
project keeps it in its Motif table, the library beside its packages, a ZIP in a metadata entry.
Placing and updating keep it; a copy starts its own. A claim, never a trust signal. See ADR 0171.
_Avoid_: Motif uuid, global id, identity (the id's word)

**Trusted Motif**: A project Motif whose revision this machine may run: any Motif of a Trusted
project, or one placed from this machine's library, made in a project here, or edited here from a
trusted revision. Revisions are recorded in `<dataRoot>/motifs/.trust.json`; the library's revisions
are trusted by derivation. An untrusted one (found at a project's open, or from a ZIP or an outside
folder) renders nothing until the user trusts its project. See ADR 0174 and ADR 0182.
_Avoid_: approved Motif (approval is a proposal's), safe Motif, verified Motif

**Trusted project**: A project folder whose Motifs this machine runs, whatever writes them: the
user, an agent, a sync service, an edit made while the app was closed. Trusting it trusts every
writer of the folder. Recorded on this machine by the folder's canonical path, never in the project;
a moved or renamed folder is another project. Only the user trusts, in the dialog that asks once per
folder or from *File > Trust this project…*. See ADR 0182.
_Avoid_: trusted workspace, safe project

**Installed Motif**: A Motif the user saved to the library, directly or by approving a proposal, with
its versions. Saving one changes no project.

**Motif row state**: A project Motif against the library Motif of its lineage: *In sync*;
*Modified*, changed since it was copied; *Update available*, an unchanged copy the library has
moved past; *Project only*, a lineage the library does not hold. Derived on every read, never stored.
_Avoid_: stale, outdated, out of date

**Update the project copy**: The user's replacement of a project Motif's folder with the library's
current version of its lineage, clips rebound to the new props schema, in one undo step.
_Avoid_: sync, pull, reinstall

**Motif version**: One saved state of an installed Motif, in its own library folder `<id>/v<n>/` and
never written over; the highest is the current one. Saving or restoring an older one adds a
version. See ADR 0172.
_Avoid_: revision (the content hash's word), history entry

**Motif proposal**: An agent's request to save one revision of a project Motif to the library
(`install_motif`), frozen when made and pending until the user decides. It adds a version to the
library Motif of the same lineage, or to a stated one at a stated version, or takes a new id from
the manifest name; a taken id is refused, never numbered. A newer proposal from the same Motif
supersedes it. Its state rides the project row as `publication` (a Motif field, not the export
sense of *Publication*). See ADR 0046.
_Avoid_: install request, pending install, publish request

**Approval**: The user's decision on a Motif proposal, made on its card in the Motifs panel:
approve adds the frozen revision to the library; reject stores the user's note. Neither changes a
project. Only the app decides; no MCP tool approves. UI word: Approve / 批准, Reject / 拒绝.
_Avoid_: confirm, accept, review (a review is the tacks' word)

**Motif preparation**:
The Workspace session's background work that persists Motif frame ranges:
used ranges when *Pre-bake all motif content* is on, full content on *Pre-bake now*.
Ready = durable coverage; preview warming = volatile memory. See ADR 0108.
A committed preview frame also stores itself and counts toward coverage
(ADR 0158); that is not preparation and is never waited on.
_Avoid_: preview-owned bake queue

**Motif cover**:
A saved image of a Motif's default appearance for the library; derived from
the package, independent of placed props.
_Avoid_: preview bake

**Motif frame reader**:
The renderer's one way to read a stored Motif frame at a scale divisor; null
means not stored or invalid, a transport failure is never null. A live capture
is not a read. See ADR 0154.
_Avoid_: frame transport, cached-frame IPC

**Motif frame request**:
One ask for a Motif frame, with its priority (current, ahead, background), that
can be reprioritized or cancelled. Requests for the same frame share one job:
in the renderer per frame and divisor, in main per cache address. See ADR 0160.
_Avoid_: coalesce key, ticket (the capture queue's word), broker job

**Capture host**:
An offscreen window showing one Motif content version, which renders its frames
for capture; another version of the same Motif can replace it in the window.
Main keeps a pool of them, at most one per content version. See
[motifs.md](docs/motifs.md#capture-host).
_Avoid_: capture page

**Motif presence**:
What a preview tells main about its Motifs: the content versions visible at
the playhead, the next to enter, and whether it plays. While it plays, main
keeps those capture hosts from side traffic. See
[motifs.md](docs/motifs.md#capture-host).
_Avoid_: demand (the lookahead's word), visible set

**Props schema (data plane)**:
A Motif's `props_schema`: five typed variants (string, color, number, enum,
media). The data contract only, no presentation. See ADR 0045, ADR 0132.
_Avoid_: prop types, control schema

**Params page (UI plane)**:
An optional `params.html` beside `index.html` that owns the Motif's props
section, in a sandboxed offline frame speaking `motif:*` postMessage verbs. One
commit is one undo entry. See ADR 0045.
_Avoid_: params UI, plugin UI

**Fallback form**:
The props form the host generates from `props_schema` when there is no params
page. The default path, not a degraded one.
_Avoid_: generated panel, auto form

## Audio effects

**Source audio analysis**:
Local amplitude measurements of an imported source: waveform, onset candidates,
energy changes, in source time. Not beats or melody. Distinct from a Pause.
_Avoid_: beat detection, melody detection

**Audio effect**:
An `Effect` on an Audio layer with an `audio.*` kind, baked once offline into
a conform sibling, never evaluated per frame. Denoise is the one kind. UI
word: Effects / 效果, Denoise / 降噪. See ADR 0063.
_Avoid_: audio filter (the ffmpeg graph), insert, plugin, realtime effect

**Effective chain**:
The enabled, catalogued, complete audio effects of a layer, in order; empty
means the raw conform plays.
_Avoid_: active chain, effect stack

**Chain signature**:
The hash over media hash, conform version and effective chain that names one
bake; equal signatures share one file.
_Avoid_: effect hash, cache key, fingerprint

**Bake**:
The ffmpeg run that writes the conform sibling a chain signature names, and
that file. Preview and export both read it. UI word: Processing… / 处理中.
_Avoid_: render, freeze, bounce

**Sample region**:
The source span a user marks as noise only, so Denoise can learn from it; the
effect still applies to the whole clip. UI word: Select region / 选区.
_Avoid_: noise selection, in/out marks, noise print

## Captions and subtitles

**Subtitle**:
A subtitle document (`.srt`, `.vtt`, `.ass`) held as a `Subtitle` pool item.
Applying it (`apply_subtitles` or a drag) lays copies of its cues as Captions.
_Avoid_: subtitle for a cue on the timeline, subtitle track

**Caption**:
One cue on the timeline: an ordinary `Text` layer on a caption-role track. UI
word: caption / 字幕.
_Avoid_: subtitle, caption layer kind (there is none)

**Text correction**:
Reference-text-assisted correction and resegmentation of caption text, on new
transcripts or existing captions. Estimated word times stay marked as
estimates. An agent passes the **script** (the full verbatim transcript) per
call and corrects text only, never cue boundaries. UI word: Text correction /
文字校正. See [captions.md](docs/captions.md).
_Avoid_: 强制对齐 (acoustic alignment), 文稿对齐

## Performance resources

**Workspace session**:
One opening of a project, identified by a generation. Reopen, Save As and
Close end it; stale completions cannot reach a later session. See ADR 0102.
_Avoid_: cache lifetime

**Resource policy**:
App-wide intent: memory target, processing effort, temporary cache space,
background work during playback. One native authority admits work on every
platform; targets are cooperative, not OS caps. UI words: Memory target /
内存使用目标, Processing effort / 处理强度, Temporary cache space / 临时缓存空间.
See ADR 0101, ADR 0150.
_Avoid_: guaranteed RAM cap, CPU percentage cap

**Derivative state**:
How far one of a media item's background jobs is: `pending`, `running`,
`ready` or `failed` with the job's reason. The derivatives are waveform,
conform, thumbnails and proxy; shot detection is not one (the call that needs
it runs it). Read on `media://{id}`, `project://media` rows and the
`import_media` answer. See [mcp.md](docs/mcp.md#resources).
_Avoid_: not generated yet (for a job that failed)

**Holder**:
What holds part of the working budget, named when admission refuses someone
else: the work's kind (a derivative job, `export`, `editor`, `model`, …) and
the media it works on. A busy refusal (`ResourceBusy`) lists the holders; a
claim larger than the whole working allowance is `ResourceBudget` instead,
which no wait admits.

**Cache budget**:
The desired combined retention of video and animation pictures, thumbnails and
waveforms; active pictures may exceed it. Not the app's memory limit.
Diagnostic word: Preview cache / 预览缓存.
_Avoid_: RAM limit, total memory cap

**Shared graphics buffer budget**:
The allowance for buffers that carry pictures to preview over the shared-texture
transport. Diagnostic word: Shared texture transfer buffers / 共享纹理传输缓冲.
_Avoid_: total VRAM limit

**Performance policy**:
The legacy preview compatibility input; saved values cannot raise the app
ceiling. No UI; see ADR 0101 and
[performance-settings.md](docs/performance-settings.md#legacy-preview-budgets).

**Computer test profile**:
A saved experimental workload recommendation with its provenance. Saving does
not apply it. See [performance-settings.md](docs/performance-settings.md).
_Avoid_: hardware capacity, optimal configuration, certification

## Recording

**Recording**:
Media the app records from one display, window or camera, optionally with
microphone and system audio, or from the microphone alone (the Video / 画面
switch off, an MP3), and adds to the open project. It is ordinary media
afterwards: nothing marks it as recorded. UI words: File menu Record… / 录制素材…,
dialog Record / 录制, settings pane Recording / 录制. See
[ADR 0194](docs/adr/0194-a-screen-recording-is-constant-frame-rate-by-construction.md).
Pausing a recording (Pause recording / 暂停录制) stops its recorded time; it is
not a **Pause** (停顿), which is a silence in speech.
_Avoid_: capture, screen capture (capture is a Motif's frames being rendered);
录屏, 屏幕录制 (except where the OS names its own permission); voiceover (TTS only); take

## Layout themes

**Layout theme**:
An app-wide preset of UI typography, dialog sizes and initial window size:
1080p, 2K or 4K, each Standard or Relaxed / 宽松. Not the color palette or
Dock layout. UI word: Layout theme / 布局主题. See [ui-tokens.md](docs/ui-tokens.md).
_Avoid_: zoom level, font-size setting, color theme

## Agent activity

**Agent view**:
The lightweight preview + mini timeline + agent panel layout, entered and left
independently of work. UI word: Agent Mode / 代理模式. See [mcp.md](docs/mcp.md#agent-panel-and-lifecycle).
_Avoid_: session (for the layout)

**Work session**:
One explicitly begun batch of agent work with an ID, owning MCP connection
and reason. Ending it releases its undo lock; it cancels nothing.
_Avoid_: view mode, agent permission, execution lock

**Silent outcome**:
A call that answers success while it ignored, dropped or did not apply part of
what it was asked, or delivered less than asked. The MCP surface never has one:
the call refuses, or a typed field says what is missing. See ADR 0156.
_Avoid_: best effort, soft failure

**MCP connection**:
A registered protocol connection, identified independently of client name.
Transport close ends its work session; registration is not a heartbeat.
_Avoid_: online agent

**Agent host**:
An app an agent runs in that connects to WeftCut's MCP server (ChatGPT / Codex,
Claude Code, Claude Desktop, DeepSeek Harness, Cursor). Its config format,
config file and preview surface (side panel, side browser or none) are one row
of the host table. See ADR 0167.
_Avoid_: platform, integration

**Content plugin**:
The `weftcut` agent plugin: two manifests and a small skill that points at the
served skill. No server and no executable; the app registers the server.
See ADR 0167.
_Avoid_: launcher, extension

**Companion page**:
The page `open_side_preview` links to, for a desktop host's side browser: the
timeline, play / pause / seek, export progress and, once the user turns it on,
the picture (the preview, encoded by the editor). Reads, never edits. Users and
agents call it the side preview, hence the tool's name. See ADR 0168,
[mcp.md](docs/mcp.md#companion-page).
_Avoid_: widget, card, dashboard

**Walkthrough**:
Step cards an agent shows in the app when the user asks how to do something:
each points at a command's control, a panel, a clip or a track and says what
to do there. It points and nothing else: the user acts. View state, not saved.
The app shows its own the same way; only those can fold to a pill, carry a
button or a folded detail, and move on when something the app watches happens.
See ADR 0201, [mcp.md](docs/mcp.md#walkthrough).
_Avoid_: guide (a snap guide or a safe-area guide), tour, tutorial, onboarding

**Walkthrough anchor**:
What a walkthrough step points at, by a name the product owns: a command id, a
panel kind, a layer id or a track id. Never a selector or a coordinate. A step
may have none, and then shows as its card alone.
Distinct from a transform anchor, a tab Anchor and an anchored marker.
_Avoid_: selector, target, element

**App prompt**:
A dialog the app opens by itself, not because the user asked: the
previous-session report, What's New at launch, the Motif trust ask as a
project opens, an agent's export panel. App prompts wait in one queue and show
one at a time, never over another dialog. The same dialog opened by the user
shows at once. See ADR 0205.
Distinct from an agent prompt (text the user gives an agent).
_Avoid_: popup, notification

**Page key**:
The secret in a companion link's fragment that opens the companion page's
data routes and nothing else. Not the MCP bearer; kept in the profile, never
rotated by itself.
_Avoid_: token, bearer (both the MCP one)

**Agent activity**:
A structured record of an MCP call or checkpoint action in this opening: who,
work session, operation, state, duration, error, history IDs. Not persisted.
_Avoid_: log entry, history entry, transcript

**Tack**:
A time range one side points the other at: an agent for the user's review, or
the user for an agent to change. Holds a conversation both sides reply in;
whose move it is follows who wrote last. Moves with the content it covered;
current while that range plays as it did, else outdated (内容已修改; on the
user's own, 已改动). Runtime-only, never in the project. UI word: Tack / 批注.
See ADR 0115, ADR 0117, ADR 0185.
_Avoid_: annotation, agent marker, review marker, comment; 标注, 备注; stale or hibernating tack

**Inbox**:
What a listener asks to learn that a tack or reply is new for it. Answers
whether and how many, never the text; a read gives that. Beside MCP, not a
tool. A listener is an agent host's hook or a script of the user's own.
See ADR 0193.
_Avoid_: mailbox, notification channel, push, subscription

**Nudge**:
The inbox's answer that something is new: no content, handed to a listener
once. An agent that gets one reads the tacks.
_Avoid_: notification, wake-up, message, alert

**Review lane**:
The row below the marker lane that shows tacks; ruler family, not a scrub
surface. UI word: Tacks / 批注 (header), review lane / 审阅行.
_Avoid_: tack track, review track

**Tacks switch**:
The editor-timeline switch that shows the Review lane; display only, on by
default, not saved. A focused tack shows whatever it says. UI word: Tacks /
批注.
_Avoid_: review overlay, 叠加层 (Motifs use it)

**Changes switch**:
The editor-timeline switch that paints the unreviewed changes' standing marks:
on clips, lanes, markers and the ruler's changed ranges. Display only, on by
default, not saved. A focused change, range or tack shows whatever it says.
UI word: Changes / 变更.
_Avoid_: review overlay, 叠加层 (Motifs use it), 审阅标记 / 变更标记 (标记 is
a marker)

**Review baseline**:
The project state the user last accepted, against which changes are
reviewed: the state just before the first agent commit since the last
approval. Owned by history; reset on open, advanced only by Approve. Not a
listed checkpoint. See ADR 0115, ADR 0197. UI word: review baseline / 审阅基线.
_Avoid_: base checkpoint, snapshot (unqualified)

**Unreviewed change**:
One entity-level difference from the review baseline, whoever made it:
added, removed or modified (新增 / 删除 / 修改). No causal inference between
entities. UI word: Change / 变更. See ADR 0116, ADR 0197.
_Avoid_: diff entry, hunk, carried change; shifted / moved as classes

**Changed range**:
A stretch of a composition that plays differently from the review baseline:
stretches that play the same are matched wherever each side has them, so
content only displaced is in none. Disabled layers, disabled tracks and
muted audio layers contribute nothing. Sound mixes in any track order,
with each audible copy counting once. Added, removed or modified by what each side
holds there, never by the classes of the changes in it; borrows its list from
the unreviewed changes playing in it. A
modified range whose layers moved apart states the offset; it is *out of
sync* (不同步) when nothing else plays differently there. Its *causes* are
the changes it lists less the layers that play the same in it; they are its
rows in the Changes list, which reads range first. UI word: Changed range /
变化区间. See ADR 0169, ADR 0195.
_Avoid_: diff hunk, region, shifted range; desync as a class

**Review weight**:
How loud an unreviewed change shows on its clip and row: full, soft (listed
only by loose out-of-sync ranges) or quiet (a cause of no changed range, so the
film plays the same there). Soft and quiet draw alike and differ in their
words. Not a class and not a stat. See ADR 0169.
_Avoid_: moved only, shifted

**Confirmed range**:
A changed range the user marked, and that still plays as it did then; any
later change in it makes it unconfirmed again. Runtime
state of the review baseline; it settles nothing (Approve all does). UI word:
Confirmed / 已确认. See ADR 0195.
_Avoid_: watched, reviewed, seen (an inbox message's `seen_at`), approved

**Cut point**:
A changed range removed with no width now: baseline content stopped there and
what followed closed up. UI word: Cut point / 删除点.
_Avoid_: seam (ADR 0116's inferred ripple seam), gap (a gap is silence)

**Approve**:
Make the current state the review baseline, all at once (no per-change
approval). Records nothing. UI word: Approve all / 全部批准. See ADR 0115.
_Avoid_: accept, commit, apply

**Revert all**:
Restore the review baseline as one undoable user commit; the baseline stays.
UI word: Revert all / 全部撤回.
_Avoid_: reject, discard, rollback

**Review focus**:
The one tack, change or changed range the agent panel and timelines point at
together; scrolls into view, never seeks. A focused range is found again after
each commit by its own changes it shares (its layers and transitions), stays
while the timeline on screen paints it whichever tab the panel shows, and can
point at one of its changes while staying the context. Walking to a range
(Alt+↑/↓) is a move, not a focus: it seeks, then focuses, and leaves the panel
as it is. The timeline on screen is the editor's focused timeline, and the
film (root) in the agent view, which watches the film. Runtime-only.
_Avoid_: selection (clips'), highlight (per-activity)

## Agent harness

What an agent knows about how a result should look and how a job runs, in
layers: etiquette, craft, style, TASTE, recipe. See ADR 0046, ADR 0126.

**Craft**:
Brand-agnostic production rules as numbers or thresholds (title-safe, minimum
hold, fades, loudness) plus anti-patterns, in the skill's `craft/`. A style
may tighten, never loosen them.
_Avoid_: best practices, taste

**Style**:
A named look as data (fonts, palette, type scale per graphic role, caption
style, transitions, timings), packaged with its Motifs and exemplars; a
project can pin it. Never prescribes order.
_Avoid_: theme (layout theme), template, preset, brand

**Project folder**:
The folder holding `project.wcpr`; may be an agent's working directory.
`Media/` holds pooled files, `Motifs/` the project Motifs, `Fonts/` the
project fonts, `Styles/` the style `TASTE.md` extends; `Cache/` is derived,
`TASTE.md` is hand-edited. Relative tool paths resolve against it. See ADR 0152.
_Avoid_: project directory

**Project file**:
`project.wcpr` in the project folder: the project's state, written by
autosave, and what Open project picks. An open takes the file or its folder
alike; a 0.8 folder's `project.json` is renamed to it on open. See ADR 0180.
_Avoid_: project.json (0.8 and earlier), entry file, manifest

**Machine-local**:
What a project folder keeps for this machine alone and a copy leaves behind:
`Cache/`, `Backups/`, `Logs/`, `output/`, the pre-upgrade `project.pre-v*.json`
files. Everything Save As copies is the project's content.
_Avoid_: temp files, junk

**Pack**:
One `.wcpk` file holding a project's content (what Save As copies), made by
File > Pack project and opened into a new folder by Open project. Machine-local
entries stay out. See ADR 0178.
_Avoid_: export (that renders video), archive, bundle

**Example project**:
A pack the app downloads for the user at a pinned hash and opens as a copy in a
new project folder: the finished film, or its materials for an agent to cut.
App settings remember the copy's folder and its walkthrough's place; the
project itself records nothing.
See ADR 0204.
_Avoid_: sample, demo, template

**File-open request**:
A project file or pack the OS asks WeftCut to open: a double-click, an Open
With, a file on the command line. It opens as the same file picked in Open
project does, on the start screen or in the editor. See ADR 0181.
_Avoid_: deep link (that is a URL scheme), launch argument

**Portability check**:
The list of what the open project still needs from outside its folder for a
copy to play the same elsewhere (File > Check portability,
`project://portability`). An untrusted Motif is not on it: its files travel.
_Avoid_: dependency scan, collect files

**Project path**:
Where a file sits inside the project folder, as `project.wcpr` records it:
`/`-separated, relative, every segment a name each OS accepts
(`Media/sub/clip.mp4`). Only `toNative` turns one into an OS path. See ADR 0175.
_Avoid_: relative path, workspace path

**Project font**:
A font face (family, weight, italic, read from the font's own tables) copied
into the project's `Fonts/` because a layer draws with its family: a Text
layer's characters, or a Motif's string props walked through its font slots.
Every face of such a family is copied, automatically; looked up before system and bundled fonts. A font file put
into `Fonts/` any other way (by hand, or with a received folder) is a project font too. Bundled and generic
families and a Motif package's own fonts are never project fonts. See ADR 0176.
_Avoid_: embedded font, packed font, collected font file

**Font exclusion**:
A family the user keeps out of `Fonts/`, listed in Settings → Project → Fonts
(`settings.excluded_fonts`). The only way to keep a font out: a project font
missing from `Fonts/` is copied again where it is installed. Excluding moves
its files to the OS trash; Allow copying ends it. See ADR 0176.
_Avoid_: blocked font, ignored font

**Missing font**:
A face a layer asks for that resolves nowhere on this machine, neither in
`Fonts/` nor installed, named before the first family in the layer's list that
draws; families after that one are fallbacks, never missing. Shown on the
layer, listed in `project://session`; the next family in the layer's list
draws instead.
_Avoid_: fallback font (what draws instead)

**TASTE**:
`TASTE.md` in the project: extends one style and overrides its fields. Always
capitals.
_Avoid_: taste (lowercase: judgment), project style

**Style Motif**:
A Motif that carries a style's shared prop keys (`ink`, `accent`,
`font_<slot>`, ...) so placing or restyling fills them from TASTE, and leaves
through its own `exit` prop. See ADR 0126.
_Avoid_: template, theme Motif

**Recipe**:
How one kind of agent job runs: an ordered subset of the stage catalog
(intake, plan, build, audit, look, critique, handoff) with an exit condition
in the signal vocabulary (audit.clean, critique.clear, user.confirmed, rounds).
One `recipes/<name>.md` per job kind. Never names a font or colour.
_Avoid_: pipeline, workflow, skill (the whole bundle)

**Graphic role**:
What a visual layer is for (`graphic_role` on text, Motif and image layers):
title, lower_third, callout, credit, logo, plate, illustration, none, or a
custom role. Captions carry none.
_Avoid_: role (a track's role, ADR 0023), kind

**Audit**:
`check_composition`'s pass over one composition against craft and TASTE.
**Findings** have severity `hard`, `warning` or `review`. An audit is
**fresh** while the composition and TASTE are unchanged.
_Avoid_: lint, validation (the model refusing a write), review (settling changes)

**Entrance and exit**:
A Text layer's `intro` / `outro` presets (fade, slide, typewriter), played
from its own start and into its own end. A Style Motif uses its `exit` prop.
_Avoid_: transition (joins two clips), animation (keyframes)
