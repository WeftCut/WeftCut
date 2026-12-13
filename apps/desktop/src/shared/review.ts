// apps/desktop/src/shared/review.ts
//
// Wire types of agent review (spec `.scratch/agent-review/spec.md` Part B;
// ADR 0115): the entity-level changes between the Review baseline and the
// current project, and the IPC view the renderer reads. Main computes them
// (main/state/reviewDiff.ts, History's baseline); the renderer only displays.

export type EntityKind = 'Composition' | 'Track' | 'Layer' | 'Marker' | 'Transition' | 'Link' | 'AudioRole' | 'Media' | 'Motif'
/** `Layer:<id>`, `Marker:<id>` … — stable across snapshots, unique project-wide. */
export type EntityKey = `${EntityKind}:${string}`

/** The key of entity `id` of `kind`. */
export function entityKey(kind: EntityKind, id: string): EntityKey { return `${kind}:${id}` }

/** The kind and id an entity key names; the id may itself hold colons. */
export function parseEntityKey(key: EntityKey): { kind: EntityKind; id: string } {
  const at = key.indexOf(':')
  return { kind: key.slice(0, at) as EntityKind, id: key.slice(at + 1) }
}

/** Net structural differences, without operation or causal inference. */
export type ChangeClass = 'added' | 'removed' | 'modified'
export type ChangeAspect = 'placement' | 'timing' | 'retime' | 'params' | 'effects' | 'keyframes' | 'label' | 'flags' | 'content'
export interface TimeRange { composition_id: string; t_start_us: number; t_end_us: number }
/** A range on one track (`track_id` null for a marker or transition). */
export interface PlacedRange extends TimeRange { track_id: string | null }

/** What a change did, as facts rather than words (ADR 0115): main derives them
 *  from the two snapshots; the renderer words them (`changes.detail.*`) in the
 *  editor's own vocabulary — the inspector's param names, the effect catalog's
 *  names — never an MCP tool's. Durations are timeline microseconds. */
export type ChangeDetail =
  | { type: 'gain'; from_db: number; to_db: number }
  /** Added or removed: the entity's length (a removed one's, as it was). */
  | { type: 'length'; duration_us: number }
  /** Direct values in each side's composition or source clock. */
  | { type: 'time'; field: 'start' | 'end' | 'source_start' | 'source_end'; from_us: number; to_us: number }
  /** This layer's window edge changed: negative removes, positive extends.
   *  Measured in timeline microseconds; never describes another entity. */
  | { type: 'trim'; side: 'start' | 'end'; delta_us: number }
  /** Moved to another track of the same composition. */
  | { type: 'track'; from: string | null; to: string | null }
  /** Moved to another composition. */
  | { type: 'composition'; from: string; to: string }
  /** Playback rate; null where it is not a constant rate. */
  | { type: 'speed'; from: number | null; to: number | null }
  /** Params whose value changed, by wire key (`opacity`, `x`…). */
  | { type: 'params'; keys: string[] }
  /** Params whose keyframes changed, by wire key. */
  | { type: 'keyframes'; keys: string[] }
  /** One effect, by its catalog type (`blur`…). */
  | { type: 'effect'; op: 'added' | 'removed' | 'changed'; effect: string }
  | { type: 'label' }
  | { type: 'enabled'; value: boolean }
  | { type: 'locked'; value: boolean }
  /** Any other difference, named by its aspect alone. */
  | { type: 'aspect'; aspect: ChangeAspect }

export interface Change {
  /** The entity's key (`Layer:<id>`…): stable across snapshots, independent of
   *  displacement and surrounding content. Each change describes exactly one
   *  entity, never expanded to related entities. */
  id: EntityKey
  class: ChangeClass
  /** The composition the change is listed under (current side, else baseline);
   *  null for a Composition, AudioRole, Media or Motif entity. */
  composition_id: string | null
  /** Measured changes to this entity, without an inferred cause. Empty for
   *  added/removed except a length; every compared difference has one. */
  details: ChangeDetail[]
  /** A removed entity's own name in the baseline (label, media or text name);
   *  absent when it had none. The current project cannot name it any more. */
  before_name?: string
  /** Historical footprints in the comparison baseline. Never current coordinates. */
  before_ranges?: PlacedRange[]
  /** Current footprints by entity identity. Removed entities have none. */
  ranges: PlacedRange[]
  /** Only the structure an edit leaves, playing the same everywhere (ADR
   *  0195): a split's pieces, a clip only displaced, a link, a track or a
   *  Group's composition added or removed. The Changes list counts these
   *  and lists none; main decides (`markStructure`). */
  structural?: true
}

/** A stretch of a composition that plays differently from the review baseline
 *  (ADR 0169): stretches that play the same are matched wherever each side has
 *  them, and what stays unmatched between two matches is one range. Content
 *  only displaced is in none. */
export interface ChangedRange {
  composition_id: string
  /** By what each side holds: `added` where nothing played (or silence),
   *  `removed` where nothing plays now, `modified` where both play something
   *  different. */
  class: ChangeClass
  /** Where it is now. Equal for a removal with no width now — a cut point,
   *  where baseline content stopped and what followed closed up. */
  t_start_us: number
  t_end_us: number
  /** Where it was in the baseline; equal when nothing was there. */
  before_start_us: number
  before_end_us: number
  /** `review` when an unreviewed change plays in it, else `user`: the
   *  range borrows its list from the entity changes inside (ADR 0115). */
  source: 'review' | 'user'
  /** The entity changes that play in it, unreviewed first. */
  change_ids: EntityKey[]
  /** A range to review that also holds the user's own changes. */
  includes_user?: true
  /** Of `change_ids`, the layers that play in the range on both sides and
   *  play the same there: listed because they play here, while what changed
   *  about them is elsewhere (the left half of a clip split further on).
   *  Absent when none. `rangeCauses` leaves them out. */
  same_ids?: EntityKey[]
  /** The user marked the range confirmed and it still plays as it did then
   *  (`main/state/reviewSeen.ts`). Absent otherwise, and on a call's ranges. */
  seen?: true
  /** Only the audio, or only the picture, plays differently — or (`sync`)
   *  nothing plays differently on its own: every layer playing on either side
   *  is the same layer playing the same content with the same values, only
   *  moved by different amounts. */
  only?: 'audio' | 'picture' | 'sync'
  /** Layers that play here moved by different amounts: they are out of sync
   *  with each other by this much, in µs — the largest spread over the
   *  range's stretches. */
  sync_offset_us?: number
  /** Sound against picture, when every sound layer apart moved as one and
   *  every picture layer as one: positive when the sound now plays later
   *  against the picture than in the baseline, in µs. */
  sound_lag_us?: number
  /** The audio role of that sound when it is one role. */
  sound_role?: 'dialogue' | 'music' | 'sfx' | 'voiceover'
  /** The layers apart are all of one kind: pictures against pictures, or
   *  sounds against sounds. Absent when picture and sound play apart. */
  sync_between?: 'picture' | 'sound'
  /** Bound sync is broken: members of one link (`Composition.links`) play
   *  apart, or dialogue-role audio plays apart from picture. */
  sync_bound?: true
  /** Silence lengthened (`added`) or shortened (`removed`), nothing else. */
  gap?: true
}

/** How a changed range's sync reads: `loose` when it is only out of sync and
 *  no bound sync is broken — one fact, drawn quietly; `bound` when linked
 *  layers or dialogue play apart; `mixed` when it is out of sync and plays
 *  differently besides; undefined when nothing moved apart. */
export type RangeSync = 'loose' | 'bound' | 'mixed'
export function rangeSync(r: ChangedRange): RangeSync | undefined {
  if (r.sync_offset_us === undefined) return undefined
  if (r.sync_bound) return 'bound'
  return r.only === 'sync' ? 'loose' : 'mixed'
}

/** Kinds a range lists for attribution though they tell it from no other: a
 *  composition's track order, a role's gain and a Motif's files, listed by
 *  every range where they make it play differently (ADR 0169, 0195). */
const SHARED_KINDS: ReadonlySet<EntityKind> = new Set(['Composition', 'AudioRole', 'Motif'])

/** Whether change `id` is of a kind every range it plays in lists. */
export const isSharedChange = (id: EntityKey): boolean => SHARED_KINDS.has(parseEntityKey(id).kind)

/** Range `r`'s own changes — its layers and transitions, what tells it from
 *  the ranges beside it, and what it is found again by after a recompute. A
 *  range of nothing else keeps all it lists. */
export function rangeOwnChanges(r: Pick<ChangedRange, 'change_ids'>): readonly EntityKey[] {
  const own = r.change_ids.filter(id => !isSharedChange(id))
  return own.length > 0 ? own : r.change_ids
}

/** What makes range `r` play differently: its own changes but those that play
 *  the same in it (`same_ids`). The rows a range shows, the steps it walks,
 *  what it outlines and what a tack opened from it carries. Its own changes
 *  when every one plays the same (a range kept by a shared kind alone). */
export function rangeCauses(r: Pick<ChangedRange, 'change_ids' | 'same_ids'>): readonly EntityKey[] {
  const own = rangeOwnChanges(r)
  if (r.same_ids === undefined) return own
  const same = new Set<string>(r.same_ids)
  const causes = own.filter(id => !same.has(id))
  return causes.length > 0 ? causes : own
}

/** Whether change `id` makes range `r` play differently: a cause of it
 *  (`rangeCauses`), or a shared kind playing in it, which makes every range it
 *  plays in differ (ADR 0195). Not every change playing in it: the left half
 *  of a clip split further on plays in ranges it makes no different. */
export function rangeMadeBy(r: Pick<ChangedRange, 'change_ids' | 'same_ids'>, id: EntityKey): boolean {
  return isSharedChange(id) ? r.change_ids.includes(id) : rangeCauses(r).includes(id)
}

/** The kind of entity a change describes. */
export function changeKind(change: Pick<Change, 'id'>): EntityKind {
  return parseEntityKey(change.id).kind
}

/** A Group layer that shows a composition containing changes ("contains
 *  changes"), at the Group layer's own footprint in its composition. Only
 *  changes with a place on that composition's timeline count — a layer,
 *  marker or transition; a track or link inside has none (a new Group's own
 *  tracks would otherwise count as changes in it). */
export interface GroupDecoration {
  layer_id: string
  composition_id: string
  t_start_us: number
  t_end_us: number
  /** Ids of the changes it contains, directly or through nested Groups. */
  change_ids: string[]
}

/** The project publication a view was computed against (ADR 0114) plus the
 *  baseline revision — together the view's identity. `baseline_revision`
 *  increases on every baseline change (initialize, re-pin, approval,
 *  attribution, reset); it never goes back, not even across a project open. */
export interface ReviewVersion { session: number; revision: number; baseline_revision: number }

/** `review_view` arguments. `held_content`: the `content_revision` of the
 *  view the caller holds — when the lists are still those, the answer is a
 *  `ReviewViewUnchanged` instead of the lists again. */
export interface ReviewViewArgs { held_content?: number }

/** What the review surfaces read (`review_view`). */
export interface ReviewView {
  version: ReviewVersion
  /** Moves whenever what this view lists does — the unreviewed list, the
   *  decorations, the ranges and the user changes they name — and only then;
   *  within one session (`version.session`), equal means the same lists. */
  content_revision: number
  /** False until the first work session begins or an agent first edits. */
  has_baseline: boolean
  /** Differences an Agent-sourced commit touched since the baseline. */
  unreviewed: Change[]
  /** Differences only the user caused that a listed range names: they play
   *  there with an agent's change. The rest never need review and are only
   *  counted. */
  user: Change[]
  /** How many user-only differences there are, listed or not. */
  user_count: number
  /** Group layers containing changes of EITHER list; filter by `change_ids`
   *  against the list on screen. */
  decorations: GroupDecoration[]
  /** Where the film plays differently (ADR 0169) with an agent's change in
   *  it; a range only the user's edits make is not listed. */
  ranges: ChangedRange[]
}

/** A `review_view` answer to a caller that holds the current lists
 *  (`held_content`): the fresh version and counts, nothing to rebuild. A
 *  commit that touched nothing reviewed — the common one — costs the
 *  renderer no list and no highlight. */
export interface ReviewViewUnchanged {
  unchanged: true
  version: ReviewVersion
  content_revision: number
  has_baseline: boolean
  user_count: number
}

/** `review_approve_all` / `review_revert_all` arguments. `version` is the
 *  view the user acted on: main acts only while it is still the current one,
 *  so a commit landing between what the user saw and their click is never
 *  approved or reverted unseen. */
export interface ReviewActionArgs extends ReviewViewArgs { version: ReviewVersion }

/** `review_mark_seen` arguments: the changed range at this place in the view
 *  held, marked confirmed or not (ADR 0195). */
export interface ReviewSeenArgs extends ReviewViewArgs {
  composition_id: string
  t_start_us: number
  t_end_us: number
  seen: boolean
}

/** What a review action answers: whether it was applied — false when
 *  `version` is no longer the current view (a mark: when no range stands at
 *  its place any more), and then nothing happened — and the fresh view either
 *  way. */
export interface ReviewActionResult { applied: boolean; view: ReviewView }

/** `review_activity_view` arguments: the history op ids of one activity row
 *  (`AgentActivity.history_ids`). */
export interface ReviewActivityArgs { history_ids: string[] }

/** What one agent call did (`review_activity_view`; spec Part B, per-activity
 *  highlight): each op's predecessor snapshot against its own, adjacent ops
 *  folded into one diff. Independent of the Review baseline and of the undo
 *  cursor. `available` is false — with no changes — once any op has left the
 *  history window (the provenance horizon, docs/mcp.md#agent-panel-and-lifecycle,
 *  is wider than the stack, so
 *  an activity can outlive its snapshots). `reverted`: every op is undone;
 *  the changes still describe what the call did, not the current state. */
export interface ReviewActivityView {
  available: boolean
  reverted: boolean
  changes: Change[]
  decorations: GroupDecoration[]
  /** Where the call made the film play differently, placed where that
   *  content plays now. */
  ranges: ChangedRange[]
}

/** Main → renderer: the baseline changed (approval, attribution, re-pin,
 *  reset). Project edits arrive as `project:changed`; a review surface
 *  refetches `review_view` on either. Coalesced per microtask. */
export const REVIEW_CHANGED_EVENT = 'review:changed'
export interface ReviewChangedPayload { baseline_revision: number }
