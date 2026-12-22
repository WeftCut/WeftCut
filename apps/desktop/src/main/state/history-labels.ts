// apps/desktop/src/main/state/history-labels.ts
import { TEXT_NAME_MAX, textSnippet } from '../../shared/textSnippet'
import type { EntityRef } from './history'
import type { Layer, Project, Uuid } from './model'
import { eachLayer } from './model'
import { mediaLabel, TRACK_ROLE_WIRE } from './summary'

/** One history row's text, carried as BOTH the i18n key the panel translates and
 *  the exact English phrase `HistoryEntry.summary` keeps on the wire.
 *
 *  Pairing them in one value is what pins the key: there is no English-prose →
 *  key lookup to fall out of step, so rewording a phrase cannot silently drop
 *  its row back to untranslated English. */
export interface HistorySummary {
  key: string; text: string
  /** i18n interpolation values for `key`. Present only for the templated
   *  summaries, whose locale strings carry the matching `{{…}}` placeholders —
   *  history-labels.test.ts gates the two against each other. */
  label_args?: Record<string, string | number>
}

/** Every recorded commit's summary. `text` is plain English for a reader:
 *  `project://history` and undo/redo answers serve it as-is, and it reads as the
 *  en-US History row does. Nothing keys on it; translation and any program
 *  that tells rows apart use `label_key`, so its wording may be corrected.
 *  Keys mirror the `history.*` group in renderer/i18n/locales/; the two key sets
 *  are gated against each other by history-labels.test.ts. */
export const HISTORY_SUMMARY = {
  captionCorrect: { key: 'history.caption.correct', text: 'Corrected caption text' },
  /** The stack's seed entry — minted by `History`'s constructor and `reset()`,
   *  not by a commit site. */
  initial: { key: 'history.initial', text: 'Initial' },

  layerAdd: { key: 'history.layer.add', text: 'Added clip' },
  layerPaste: { key: 'history.layer.paste', text: 'Pasted clip' },
  layerDuplicate: { key: 'history.layer.duplicate', text: 'Duplicated clip' },
  layerMove: { key: 'history.layer.move', text: 'Moved clip' },
  layersShift: { key: 'history.layer.shift', text: 'Shifted clips' },
  layerMoveToNewTrack: { key: 'history.layer.move_to_new_track', text: 'Moved to a new track' },
  layerRestack: { key: 'history.layer.restack', text: 'Restacked clip' },
  layerTrim: { key: 'history.layer.trim', text: 'Trimmed clip' },
  layerSplit: { key: 'history.layer.split', text: 'Split clip' },
  layerSplitByShots: { key: 'history.layer.split_by_shots', text: 'Split clip by shots' },
  layerDeleteMulti: { key: 'history.layer.delete_multi', text: 'Deleted clips' },
  layerRippleDelete: { key: 'history.layer.ripple_delete', text: 'Ripple deleted clips' },
  // A multi-split whose discarded segments also closed their holes — the
  // pause cut's entry. Its own label because "split by shots" would name a
  // detector the edit never ran.
  layerSplitAndRipple: { key: 'history.layer.split_and_ripple', text: 'Split clip and closed the gaps' },
  // Delete start to playhead / Delete end from playhead
  // (docs/features.md#delete-start-or-end): a split and a ripple delete in one
  // entry, named for the part that went.
  layerDeleteStart: { key: 'history.layer.delete_start', text: 'Deleted clip start' },
  layerDeleteEnd: { key: 'history.layer.delete_end', text: 'Deleted clip end' },
  // A selected gap closed (docs/features.md#ripple-delete). Its own group
  // rather than a `layer.*` key: the subject of the edit is the gap, and no
  // layer was deleted.
  gapClose: { key: 'history.gap.close', text: 'Closed gap' },
  layerUpdate: { key: 'history.layer.update', text: 'Updated clip' },
  layerUpdateParams: { key: 'history.layer.update_params', text: 'Updated clip params' },
  layerKeyframeParam: { key: 'history.layer.keyframe_param', text: 'Keyframed clip param' },
  layerKeyframeParams: { key: 'history.layer.keyframe_params', text: 'Keyframed clip params' },
  layerKeyframeParamsMulti: { key: 'history.layer.keyframe_params_multi', text: 'Keyframed params across clips' },
  layerScaleLink: { key: 'history.layer.scale_link', text: 'Linked scale' },
  layerScaleUnlink: { key: 'history.layer.scale_unlink', text: 'Unlinked scale' },
  layerSeparateAudio: { key: 'history.layer.separate_audio', text: 'Separated audio' },
  layerAddAvPair: { key: 'history.layer.add_av_pair', text: 'Added A/V pair' },

  trackAdd: { key: 'history.track.add', text: 'Added track' },
  trackDelete: { key: 'history.track.delete', text: 'Deleted track' },
  trackMove: { key: 'history.track.move', text: 'Moved track' },
  trackRename: { key: 'history.track.rename', text: 'Renamed track' },
  /** Not `Added caption track`: the cues pack into a caption track already there
   *  when it has room (ADR 0026), so a track is opened only sometimes and the row
   *  names what always happened. */
  trackAddCaption: { key: 'history.track.add_caption', text: 'Added captions' },

  markerAdd: { key: 'history.marker.add', text: 'Added marker' },
  markerAddShots: { key: 'history.marker.add_shots', text: 'Added shot markers' },
  markerUpdate: { key: 'history.marker.update', text: 'Updated marker' },
  markerRemove: { key: 'history.marker.remove', text: 'Removed marker' },
  markerAttach: { key: 'history.marker.attach', text: 'Anchored marker to clip' },
  markerDetach: { key: 'history.marker.detach', text: 'Detached marker' },

  effectAdd: { key: 'history.effect.add', text: 'Added effect' },
  effectUpdate: { key: 'history.effect.update', text: 'Updated effect' },
  effectReorder: { key: 'history.effect.reorder', text: 'Reordered effect' },
  effectRemove: { key: 'history.effect.remove', text: 'Removed effect' },

  transitionAdd: { key: 'history.transition.add', text: 'Added transition' },
  transitionUpdate: { key: 'history.transition.update', text: 'Updated transition' },
  transitionRemove: { key: 'history.transition.remove', text: 'Removed transition' },

  linkCreate: { key: 'history.link.create', text: 'Created link' },
  linkDissolve: { key: 'history.link.dissolve', text: 'Dissolved link' },
  linkAddMembers: { key: 'history.link.add_members', text: 'Added link members' },
  linkRemoveMembers: { key: 'history.link.remove_members', text: 'Removed link members' },

  // Groups (ADR 0052). `groupCreate` is templated — see groupCreateSummary.
  groupUngroup: { key: 'history.group.ungroup', text: 'Ungrouped' },
  groupRename: { key: 'history.group.rename', text: 'Renamed Group' },
  compositionDelete: { key: 'history.composition.delete', text: 'Deleted Group' },

  captionRestyle: { key: 'history.caption.restyle', text: 'Restyled captions' },
  captionMerge: { key: 'history.caption.merge', text: 'Merged captions' },
  styleRestyle: { key: 'history.style.restyle', text: 'Restyled to the project style' },

  /** Revert all from the Changes tab: the Review baseline restored. */
  reviewRevert: { key: 'history.review.revert', text: 'Reverted unreviewed changes' },
} satisfies Record<string, HistorySummary>

// ── templated summaries — the phrase embeds runtime data, so the text is built
//    per call while the key stays a literal at exactly one site. ──

/** "clip" after a count of one, else "clips", as the en-US `_one`/`_other` forms write it. */
const clipWord = (count: number): string => (count === 1 ? 'clip' : 'clips')

/** `remove_media force=true` — the cascade summary names the media and counts
 *  the layers that went with it. */
export function removedMediaSummary(media: Uuid, referencingCount: number): HistorySummary {
  return {
    key: 'history.media.remove_cascade', text: `Removed media ${media} and ${referencingCount} referencing ${clipWord(referencingCount)}`,
    label_args: { media, count: referencingCount },
  }
}
/** `set_project_motif` — a Motif the project now holds a revision of: `added`
 *  when the table had no entry for it, else an edit of its folder. */
export function projectMotifSummary(motif: string, added: boolean): HistorySummary {
  return added
    ? { key: 'history.motif.add', text: `Added Motif ${motif}`, label_args: { motif } }
    : { key: 'history.motif.edit', text: `Edited Motif ${motif}`, label_args: { motif } }
}
/** `remove_project_motif` — the table entry goes; the folder stays on disk. */
export function removedProjectMotifSummary(motif: string): HistorySummary {
  return { key: 'history.motif.remove', text: `Removed Motif ${motif}`, label_args: { motif } }
}
/** `update_project_motif` — the project copy replaced by the library's. */
export function updatedProjectMotifSummary(motif: string): HistorySummary {
  return { key: 'history.motif.update', text: `Updated Motif ${motif} from the library`, label_args: { motif } }
}
/** `set_role_gain` — the summary names the audio role. */
export function roleGainSummary(role: string): HistorySummary {
  return { key: 'history.audio.set_role_gain', text: `Set ${role} role gain`, label_args: { role } }
}
/** `restore_checkpoint` — the summary quotes the checkpoint's own label. */
export function restoredCheckpointSummary(label: string): HistorySummary {
  return { key: 'history.checkpoint.restore', text: `Restored to checkpoint '${label}'`, label_args: { label } }
}
/** `place_recording` — the summary quotes the recording's name in the media pool. */
export function placedRecordingSummary(name: string): HistorySummary {
  return { key: 'history.layer.record', text: `Recorded '${name}'`, label_args: { name } }
}
/** `paste_layers` — the summary counts the clones. */
export function addedLayersSummary(count: number): HistorySummary {
  return { key: 'history.layer.add_multi', text: `Added ${count} ${clipWord(count)}`, label_args: { count } }
}

export function pastedLayersSummary(count: number): HistorySummary {
  return { key: 'history.layer.paste_multi', text: `Duplicated ${count} ${clipWord(count)}`, label_args: { count } }
}
/** `groups_create` — the summary counts the members that went into the Group. */
export function groupCreateSummary(count: number): HistorySummary {
  return { key: 'history.group.create', text: `Grouped ${count} ${clipWord(count)}`, label_args: { count } }
}
/** `groups_add_members` — the summary counts the members that joined it. */
export function groupAddMembersSummary(count: number): HistorySummary {
  return { key: 'history.group.add_members', text: `Added ${count} ${clipWord(count)} to Group`, label_args: { count } }
}
/** `move_layers_to_composition` — the summary names the DESTINATION, which is
 *  the only thing that tells this row from an ordinary move.
 *
 *  Two keys rather than one `{{composition}}` that may be blank, the same shape
 *  `layersEnabledSummary` uses: a composition with no stored label is named by a
 *  DERIVED name only the renderer can build, and the root has no name at all —
 *  it is the timeline — so the unnamed case is a phrase each locale writes for
 *  itself rather than a hole main fills with a uuid. */
export function moveToCompositionSummary(count: number, compositionName: string | null): HistorySummary {
  const name = compositionName?.trim()
  return name
    ? { key: 'history.layer.move_to_composition', text: `Moved ${count} ${clipWord(count)} to ${name}`, label_args: { count, composition: name } }
    : { key: 'history.layer.move_to_composition_unnamed', text: `Moved ${count} ${clipWord(count)} elsewhere`, label_args: { count } }
}
/** `set_layers_enabled` — one key per direction rather than a `{{state}}`
 *  placeholder, so each locale conjugates the verb natively. */
export function layersEnabledSummary(enabled: boolean, count: number): HistorySummary {
  return enabled
    ? { key: 'history.layer.enabled_multi', text: `Enabled ${count} ${clipWord(count)}`, label_args: { count } }
    : { key: 'history.layer.disabled_multi', text: `Disabled ${count} ${clipWord(count)}`, label_args: { count } }
}

/** Every key this module can emit — the table's plus the templated ones,
 *  harvested from the builders themselves so a renamed key cannot slip past the
 *  locale drift test. */
export const HISTORY_SUMMARY_KEYS: readonly string[] = [
  ...Object.values(HISTORY_SUMMARY).map((s) => s.key),
  removedMediaSummary('', 0).key,
  roleGainSummary('').key,
  projectMotifSummary('', true).key,
  projectMotifSummary('', false).key,
  removedProjectMotifSummary('').key,
  updatedProjectMotifSummary('').key,
  restoredCheckpointSummary('').key,
  placedRecordingSummary('').key,
  addedLayersSummary(0).key,
  pastedLayersSummary(0).key,
  groupCreateSummary(0).key,
  groupAddMembersSummary(0).key,
  moveToCompositionSummary(0, 'x').key,
  moveToCompositionSummary(0, null).key,
  layersEnabledSummary(true, 0).key,
  layersEnabledSummary(false, 0).key,
]

// ── entity labels — the other half of a readable row ──

/** One resolved `affected` entry's name.
 *
 *  `{ text }` is a real name — the entity's own label, its media's label, or (as
 *  the last resort) its raw id. `{ label_key }` is a DERIVED name, which ONLY
 *  the renderer can translate, so the key (plus any interpolation values)
 *  travels instead of an English word: main holds no locale bundle, and shipping
 *  "Color" into a zh-CN panel would name a clip differently from the clip
 *  itself.
 *
 *  Render it as `'text' in l ? l.text : t(l.label_key, l.label_args ?? {})`. */
export type EntityLabel =
  | { text: string }
  | { label_key: string; label_args?: Record<string, string | number> }

/** renderer/lib/layerName.ts's own expression, `t("kinds." + kind.toLowerCase())`. */
const kindKey = (kind: string): { label_key: string } => ({ label_key: `kinds.${kind.toLowerCase()}` })

/** A track with no stored label, named exactly as renderer/lib/trackName.ts
 *  names it: from its role, else from its 1-based slot in the track vector.
 *  `index` is that slot, which is the same number the renderer computes — the
 *  header and the history row cannot disagree. */
function derivedTrackKey(role: string | null, index: number): { label_key: string; label_args?: Record<string, number> } {
  const wire = role !== null ? TRACK_ROLE_WIRE[role] : undefined
  if (wire !== undefined) return { label_key: `tracks.roles.${wire}` }
  return { label_key: 'tracks.positional', label_args: { n: index + 1 } }
}

/** Every `label_key` a label can carry: the six LayerParams discriminants,
 *  `Marker` (markers have no kind discriminant of their own — the rung exists so
 *  a blank-labelled marker names its kind instead of falling through to a
 *  36-char uuid), and the derived track names. Enumerated so the locale test can
 *  check they all resolve — an unresolvable one renders as a raw key in the
 *  panel. */
export const ENTITY_LABEL_KEYS: readonly string[] = [
  ...['VideoClip', 'ImageOverlay', 'Audio', 'Text', 'Color', 'Motif', 'Marker'].map((k) => kindKey(k).label_key),
  ...[...Object.keys(TRACK_ROLE_WIRE), null].map((role) => derivedTrackKey(role, 0).label_key),
]

/** The one name a layer is shown under — the main-side twin of
 *  renderer/lib/layerName.ts `layerDisplayName`: own label (blank counts as
 *  absent), else its media's label, else a Text layer's own words, else its
 *  kind. Never the uuid, so a history row cannot name a clip differently from
 *  the clip itself. */
function layerLabel(p: Project, l: Layer): EntityLabel {
  const own = l.label?.trim()
  if (own) return { text: own }
  // `layerParamsView` fills `media_label` from the pool and falls back to the
  // media id when the item is absent — the renderer shows the same string there.
  if ('media' in l.params) {
    const item = p.media_pool[l.params.media]
    const media = (item ? mediaLabel(item) : l.params.media).trim()
    if (media) return { text: media }
  }
  // Real text, so it travels as `text` and not as a key: unlike the kind rung
  // there is nothing here for the renderer to translate. `textSnippet` is
  // imported rather than reimplemented — this rung and the renderer's must
  // collapse and truncate identically or a caption gets two names.
  if (l.params.kind === 'Text') {
    const content = textSnippet(l.params.content, TEXT_NAME_MAX)
    if (content) return { text: content }
  }
  return kindKey(l.params.kind)
}

/** One ref's name in ONE snapshot, or null when that snapshot doesn't hold it.
 *  `layers` is the caller's memoized flattening of `p` — see resolveEntityLabels.
 *
 *  Every branch runs the same chain the Layer one does: own label (BLANK COUNTS
 *  AS ABSENT — the panel filters zero-length names out, so an untrimmed `'  '`
 *  would render a row with no entity name at all), then the kind rung. Only a ref
 *  the snapshot does not hold returns null. */
function labelIn(p: Project, layers: Layer[], ref: EntityRef): EntityLabel | null {
  switch (ref.kind) {
    case 'Layer': {
      const l = layers.find((x) => x.id === ref.id)
      return l ? layerLabel(p, l) : null
    }
    case 'Track': {
      // Whichever composition holds it; the derived name's index is the track's
      // position inside ITS OWN composition.
      for (const c of Object.values(p.compositions)) {
        const index = c.tracks.findIndex((x) => x.id === ref.id)
        if (index < 0) continue
        const t = c.tracks[index]
        const own = t.label?.trim()
        // The DERIVED name, not the dominant-layer-class one: a role-stamped
        // track's label is null, and the kind rung would render "Video" in a
        // history row while its header reads "A roll".
        return own ? { text: own } : derivedTrackKey(t.role, index)
      }
      return null
    }
    case 'Marker': {
      for (const c of Object.values(p.compositions)) {
        const m = c.markers.find((x) => x.id === ref.id)
        if (!m) continue
        const own = m.label.trim()
        // Markers carry no kind discriminant, so the rung is the word itself —
        // without it a blank-labelled marker fell through to the raw uuid, which
        // is exactly what this module's "Never the uuid" rule forbids.
        return own ? { text: own } : kindKey('Marker')
      }
      return null
    }
  }
}

/** Memoized flattening of every composition's layers, keyed on snapshot
 *  IDENTITY, for the span of ONE `view()` call.
 *
 *  Consecutive stack entries SHARE snapshot objects — entry i's `after` is entry
 *  i+1's `before` — so a naive resolve flattens every snapshot twice; this is
 *  what a view resolving many rows at once (the panel's first read, a read
 *  after an `*Everywhere` patch) pays. The Map is per-call and dropped with it,
 *  so it can never serve a stale flattening: `History` replaces snapshot objects
 *  wholesale on every patch-everywhere path rather than mutating them. */
export function createLayerFlattener(): (p: Project) => Layer[] {
  const cache = new Map<Project, Layer[]>()
  return (p) => {
    const hit = cache.get(p)
    if (hit) return hit
    const flat = [...eachLayer(p)].map((e) => e.layer)
    cache.set(p, flat)
    return flat
  }
}

/** Human names for one entry's `affected` — the whole reason this runs in main:
 *  the renderer holds only CURRENT state, so a row whose entity has since been
 *  deleted could only ever print a uuid there.
 *
 *  Two snapshots, because a `HistoryEntry` stores the state AFTER its own op:
 *  an add / update / move is named from `after` (which holds the entity), a
 *  DELETE only from `before` (the predecessor entry's state — the post-op
 *  snapshot no longer holds what the op removed). Hence the fallback chain,
 *  and hence `Deleted layer 「Clip 01」` renders a name rather than a uuid.
 *
 *  Returns a PARALLEL array (same length, same order as `affected`) so the two
 *  cannot desync. A ref neither snapshot names falls back to its raw id.
 *
 *  `flatten` is the caller's memo — `view()` passes ONE flattener across the
 *  entries it resolves so a snapshot shared by two adjacent entries is flattened
 *  once, not twice. The default keeps a lone call self-contained. `History`
 *  keeps each entry's result (`labelsAt`), so this runs once per row, not once
 *  per row per view. */
export function resolveEntityLabels(
  after: Project, before: Project | null, affected: EntityRef[],
  flatten: (p: Project) => Layer[] = createLayerFlattener(),
): EntityLabel[] {
  if (affected.length === 0) return []
  // `flatten(before)` is reached only when `after` cannot name the ref, so an
  // entry whose refs all resolve from its own snapshot never touches the
  // predecessor at all.
  return affected.map((ref): EntityLabel =>
    labelIn(after, flatten(after), ref)
      ?? (before !== null ? labelIn(before, flatten(before), ref) : null)
      ?? { text: ref.id })
}
