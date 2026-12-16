import type { PanelKind } from "./panelKinds";

export const APP_MENU_COMMAND_IDS = [
  "addColorLayer",
  "addTextLayer",
  "openMotifPicker",
  "openAgentPanel",
  "enterAgentMode",
  "createCheckpoint",
  "moveToNewTrack",
  "toggleMarkersVisible",
  "applyDefaultTransition",
  "openVoiceoverDialog",
  "recordScreen",
  "checkPortability",
  "projectTrust",
  "packProject",
  "openProject",
] as const;

export const SELF_CONTAINED_COMMAND_IDS = [
  "fitLayerToFrame",
  "fillLayerFrame",
  "restoreLayerSize",
  "editCrop",
  "resetCrop",
  "toggleSafeAreaGuides",
  "togglePreviewGrid",
  "togglePreviewSnap",
  "centerHorizontally",
  "centerVertically",
  "toggleTailSnap",
  "toggleTacksShown",
  "toggleChangesShown",
  "addTack",
  "setPlaybackResolutionFull",
  "setPlaybackResolutionHalf",
  "setPlaybackResolutionQuarter",
  "cyclePlaybackResolution",
  "previewZoomIn",
  "previewZoomOut",
] as const;

export type WidgetAction = "submitTack" | "replyToTack" | "finishInlineText" | "pickFromScreen";

export type ActionId =
  | WidgetAction
  | (typeof APP_MENU_COMMAND_IDS)[number]
  | (typeof SELF_CONTAINED_COMMAND_IDS)[number]
  | "stopScreenRecording"
  | "zoomTimelineFit"
  | "save"
  | "saveAs"
  | "closeProject"
  | "undo"
  | "redo"
  | "togglePlay"
  | "selectAll"
  | "deselectAll"
  | "deleteSelected"
  | "rippleDeleteSelected"
  | "copySelected"
  | "pasteAtPlayhead"
  | "splitAtPlayhead"
  | "deleteStartToPlayhead"
  | "deleteEndFromPlayhead"
  | "importMedia"
  | "export"
  | "selectTool"
  | "toggleBladeMode"
  | "selectTextTool"
  | "selectHandTool"
  | "previewZoomFit"
  | "toggleLog"
  | "focusLogSearch"
  | "toggleDisplayMode"
  | "toggleFollowPlayhead"
  | "zoomTimelineIn"
  | "zoomTimelineOut"
  | "focusNextPanel"
  | "focusPreviousPanel"
  | "toggleMaximizePanel"
  | "restoreMaximizedPanel"
  | "groupSelected"
  | "ungroupSelected"
  | "openGroup"
  | "addToGroup"
  | "moveToComposition"
  | "autoCaptionSelected"
  | "detectPausesSelected"
  | "describeSelected"
  | "reviewShots"
  | "toggleLinkSelected"
  | "toggleLinkOverride"
  | "nudgeBack"
  | "nudgeForward"
  | "nudgeLargeBack"
  | "nudgeLargeForward"
  | "resyncAudioToVideo"
  | "seekFrameBack"
  | "seekFrameForward"
  | "seekSecondBack"
  | "seekSecondForward"
  | "seekPrevEdit"
  | "seekNextEdit"
  | "seekStart"
  | "seekEnd"
  | "markIn"
  | "markOut"
  | "addMarkerAtPlayhead"
  | "dragNewTack"
  | "seekPrevMarker"
  | "seekNextMarker"
  | "seekPrevChangedRange"
  | "seekNextChangedRange"
  | "playChangedRange"
  | "toggleConfirmChangedRange"
  | "clearRange"
  | "openSearchPalette"
  | "openSettings";

interface ActionDef {
  defaultKeys: string[];
  system?: boolean;
  /// A focused editor or an exclusive tool supplies its own event target.
  widget?: "tackCompose" | "tackReply" | "inlineText" | "picker";
  labelKey: string;
  /// A second, muted line under the label in Settings → Keyboard. For the
  /// actions whose handler DISPATCHES on which selection is armed, where the
  /// label can only name one of the two things the key does: without the hint
  /// the panel is not merely terse, it is wrong about half the presses.
  /// Nothing else earns one — a label that already says what the key does
  /// gains nothing from a sentence repeating it.
  hintKey?: string;
  /// While an `<input>` / `<textarea>` / `contentEditable` is focused,
  /// chord bindings (Ctrl/Meta/Alt) fire by default and bare keys don't
  /// (derived at `resolveEntries`). Set only to force the opposite for
  /// one action — e.g. copy/paste stay native inside text fields.
  fireWhenEditing?: boolean;
  /// Key-repeat events (`e.repeat === true`) re-fire the handler only
  /// when true; otherwise repeats are consumed without firing — letting
  /// one through would re-arm the focused control's native Space
  /// activation. Set for bindings the user holds down (undo/redo,
  /// arrow seeks).
  repeatable?: boolean;
  /// Dispatch in the keydown CAPTURE phase so the binding wins over a
  /// focused chrome control that would otherwise consume the key
  /// (NLE-style transport). The dispatcher still yields to text editors
  /// and open transient widgets — see `useShortcuts`. Reserve for bare
  /// single keys that read as global app commands.
  captureGlobal?: boolean;
  /// Panels this action belongs to (ADR 0041). Absent ⇒ global: transport,
  /// seeking, mark in/out, tool arming, save/export are app commands wherever
  /// focus sits.
  ///
  /// The gate is STRICT — a scoped action yields whenever the active focus
  /// region is not in its list, `null` (app chrome, a dialog, the startup
  /// screen) included. That matches Premiere/Resolve: Delete with the Program
  /// Monitor focused does nothing. It is only safe because `useFocusRegions`
  /// lands focus on a real region for every press on panel content, so a user
  /// who can see a selection has already focused the panel holding it.
  scope?: readonly PanelKind[];
  /// Default-only action kept in this single catalogue for dispatch, menus and
  /// conflict checks, but hidden from Settings → Keyboard and locked against
  /// overrides.
  configurable?: false;
}

/// Actions that operate on the TIMELINE's selection. A literal rather than a
/// `PANEL_KINDS` lookup so this module stays type-only against the panel
/// registry (which pulls in i18n).
///
/// Widening this to `["timeline", "attribute", "effect"]` is the one-line
/// change if "Delete while the Attribute panel is focused" starts reading as a
/// bug — the property panels edit the timeline selection, so an argument
/// exists. Premiere/Resolve are strict, so strict is where this starts.
const TIMELINE_SELECTION: readonly PanelKind[] = ["timeline"];

export const ACTION_DEFS: Record<ActionId, ActionDef> = {
  save:            { defaultKeys: ["Mod+S"],               labelKey: "actions.save" },
  saveAs:          { defaultKeys: ["Mod+Shift+S"],         labelKey: "actions.save_as" },
  closeProject:    { defaultKeys: ["Mod+W"],               labelKey: "actions.save_and_close" },
  // Project history, and only outside a text field: inside one, Cmd+Z means
  // "undo my typing", which the platform already does — the macOS Edit menu's
  // `role: 'undo'` and Chromium's own editor elsewhere. Consuming the chord
  // there (the chord default) suppressed both and silently reverted a project
  // edit instead. Same reasoning as copy/paste below.
  undo:            { defaultKeys: ["Mod+Z"],               labelKey: "actions.undo", repeatable: true, fireWhenEditing: false },
  redo:            { defaultKeys: ["Mod+Shift+Z"],         labelKey: "actions.redo", repeatable: true, fireWhenEditing: false },
  // captureGlobal: Space must toggle playback even when focus is parked on a
  // menubar trigger / toolbar button after a click — a Base UI trigger would
  // otherwise treat Space as "open the menu".
  togglePlay:      { defaultKeys: ["Space"],               labelKey: "actions.toggle_play", captureGlobal: true },
  // Whole-selection commands, at the keys Premiere, Resolve and FCP all agree
  // on. Nothing else in this app claims `Mod+A`.
  //
  // `fireWhenEditing: false` for the copy/paste reason, and here it is what
  // makes text selection work at all: inside a rename field or a numeric input
  // `Mod+A` has to stay the platform's "select all text". Standing down WITHOUT
  // `preventDefault` is also what lets the chord fall through to the macOS
  // `role: 'editMenu'` Select All (`main/appMenu.ts`).
  //
  // `scope` matches `deleteSelected` — with the media pool focused, `Mod+A` is
  // not "select every clip in the timeline". The handlers live in Timeline
  // rather than App's catalogue because Timeline is the only place that knows
  // which tracks are RENDERED: A/B Roll display mode hides role-less tracks, and
  // a Select All reaching them would arm a Delete for clips that are off screen.
  selectAll:       { defaultKeys: ["Mod+A"],               labelKey: "actions.select_all",   fireWhenEditing: false, scope: TIMELINE_SELECTION },
  deselectAll:     { defaultKeys: ["Mod+Shift+A"],         labelKey: "actions.deselect_all", fireWhenEditing: false, scope: TIMELINE_SELECTION },
  deleteSelected:  { defaultKeys: ["Delete", "Backspace"], labelKey: "actions.delete_selected", hintKey: "hints.delete_selected", fireWhenEditing: false, scope: TIMELINE_SELECTION },
  // Delete that also CLOSES the span — Premiere's default chord, and bare
  // Delete stays the lift: Premiere, Resolve and CapCut all keep it that way,
  // and a new feature does not repurpose a key every existing user already
  // presses. Both spellings for `deleteSelected`'s reason — a full keyboard
  // sends `Delete`, a laptop's `Fn`-less one sends `Backspace`.
  rippleDeleteSelected: { defaultKeys: ["Shift+Delete", "Shift+Backspace"], labelKey: "actions.ripple_delete_selected", hintKey: "hints.ripple_delete_selected", fireWhenEditing: false, scope: TIMELINE_SELECTION },
  // Clipboard actions belong to the timeline, not an active text editor. The
  // explicit false preserves native copy/paste inside inputs and text fields;
  // `scope` is the coarser statement of the same idea — with the preview or the
  // media pool focused, Ctrl+C is not "copy my timeline selection".
  copySelected:    { defaultKeys: ["Mod+C"],               labelKey: "actions.copy_selected", hintKey: "hints.copy_selected", fireWhenEditing: false, scope: TIMELINE_SELECTION },
  pasteAtPlayhead: { defaultKeys: ["Mod+V"],               labelKey: "actions.paste_at_playhead", hintKey: "hints.paste_at_playhead", fireWhenEditing: false, scope: TIMELINE_SELECTION },
  // Cut at the playhead — the one edit that earns a chord outright, and the
  // Blade's keyboard half (the tool can only cut where the pointer is). `Mod+B`
  // rather than Premiere's `Mod+K` because `Mod+K` is the search palette here;
  // `Mod+B` is FCP's and CapCut's key for the same operation, so it is not an
  // invention. `fireWhenEditing: false` for the copy/paste reason above and one
  // more: inside a text field the platform reads Ctrl+B as "bold", and a clip
  // silently splitting while a layer is being renamed is the worst version of
  // this key. `scope` matches `deleteSelected` — with the media pool focused,
  // Ctrl+B is not an edit to the timeline.
  splitAtPlayhead: { defaultKeys: ["Mod+B"],               labelKey: "actions.split_at_playhead", fireWhenEditing: false, scope: TIMELINE_SELECTION },
  // A split at the playhead plus a ripple delete of one side, for trimming a
  // rough cut by ear (docs/features.md#delete-start-or-end). `Q` / `W` are
  // Premiere's keys for the same edit, and bare letters for the tool keys'
  // reason: a cleanup pass presses them at most cuts. Bare keys stay dead in a
  // text field; `scope` matches Split's.
  deleteStartToPlayhead: { defaultKeys: ["Q"],             labelKey: "actions.delete_start_to_playhead", scope: TIMELINE_SELECTION },
  deleteEndFromPlayhead: { defaultKeys: ["W"],             labelKey: "actions.delete_end_from_playhead", scope: TIMELINE_SELECTION },
  importMedia:     { defaultKeys: ["Mod+I"],               labelKey: "actions.import_media" },
  export:          { defaultKeys: ["Mod+E"],               labelKey: "actions.export" },
  // Modal timeline tools, one key per tool (`toolStore.ts`): `V` arms
  // Selection, `C` arms the Blade. Both are IDEMPOTENT — pressing a tool's
  // key twice keeps that tool. `Esc` also returns to Selection (handled in
  // Timeline). While the Blade is armed, clicking a layer splits it at the
  // click point (snapped to the composition-frame grid) instead of
  // selecting/dragging it. Bare-letter chords don't fire in text inputs.
  //
  // `toggleBladeMode` keeps its historical id so users' persisted keybinding
  // overrides survive; it no longer toggles — it selects the Blade.
  //
  // `T` arms the Text tool, Premiere's Type-tool key: a preview click edits
  // the Text layer under the pointer or creates one at the click point
  // (`preview/TextToolOverlay.tsx`). Every tool key is a bare letter because a
  // tool switch is a reflex; the display-mode toggle that used to hold `T` is
  // not one, so it moved to the chord below.
  selectTool:      { defaultKeys: ["V"],                   labelKey: "actions.select_tool" },
  toggleBladeMode: { defaultKeys: ["C"],                   labelKey: "actions.toggle_blade_mode" },
  selectTextTool:  { defaultKeys: ["T"],                   labelKey: "actions.select_text_tool" },
  selectHandTool:  { defaultKeys: ["H"],                   labelKey: "actions.select_hand_tool" },
  toggleLog:       { defaultKeys: ["Mod+`"],               labelKey: "actions.toggle_log" },
  focusLogSearch:  { defaultKeys: ["Mod+Shift+`"],         labelKey: "actions.focus_log_search" },
  // `Shift+T` flips the app-level `display_mode` (A/B Roll ↔ All Tracks, see
  // `shared/app-settings.ts`). A chord and not a bare letter for the reason
  // `toggleFollowPlayhead` gives: a view toggle is not a reflex, and the bare
  // `T` went to the Text tool. Rebindable through Settings → Keyboard; a user's
  // persisted override is keyed by this id and survives the move.
  toggleDisplayMode: { defaultKeys: ["Shift+T"],           labelKey: "actions.toggle_display_mode" },
  // Whether the timeline pages its view to keep the playhead on screen
  // (`timeline/followPlayhead.ts`). Shift+F rather than a bare letter: the
  // single-key space is reserved for the tools and mark points a user hits
  // hundreds of times a session, and this is a preference they flip when a
  // manual inspection needs the view to hold still.
  toggleFollowPlayhead: { defaultKeys: ["Shift+F"],        labelKey: "actions.toggle_follow_playhead" },
  // Timeline zoom, at the Premiere/FCP7 key positions. One press is one
  // doubling, anchored on the playhead (`timeline/zoom.ts`) — the wheel gesture
  // anchors the cursor, and a key press has no pointer to anchor.
  //
  // Zoom the last focused timeline even when the preview has focus.
  zoomTimelineFit: { defaultKeys: ["Mod+0"], labelKey: "actions.zoom_timeline_fit", fireWhenEditing: false },
  zoomTimelineIn:  { defaultKeys: ["=", "Mod+=", "Mod+Shift++", "Mod++"], fireWhenEditing: false, labelKey: "actions.zoom_timeline_in" },
  zoomTimelineOut: { defaultKeys: ["-", "Mod+-"], fireWhenEditing: false, labelKey: "actions.zoom_timeline_out" },
  // The preview's one key: back to Fit, recentred — Resolve's `Z` on its
  // viewer, and the one preview-zoom operation worth a key, since every other
  // scale is a wheel notch away and the readout menu names the rest. Zoom
  // in/out are unbound by default (`appCommands.ts`).
  previewZoomFit:  { defaultKeys: ["Z"],                   labelKey: "actions.preview_zoom_fit" },
  focusNextPanel: {
    defaultKeys: ["Ctrl+Shift+Period"],
    labelKey: "actions.focus_next_panel",
    fireWhenEditing: false,
  },
  focusPreviousPanel: {
    defaultKeys: ["Ctrl+Shift+Comma"],
    labelKey: "actions.focus_previous_panel",
    fireWhenEditing: false,
  },
  toggleMaximizePanel: {
    defaultKeys: ["Backquote"],
    labelKey: "actions.toggle_maximize_panel",
    fireWhenEditing: false,
  },
  restoreMaximizedPanel: {
    defaultKeys: ["Escape"],
    labelKey: "actions.restore_maximized_panel",
    fireWhenEditing: false,
    configurable: false,
  },
  // `docs/features.md#groups` — pre-compose and its inverse, at the keys AE
  // (`Mod+Shift+C` for precompose) declined to standardise and Premiere,
  // Resolve and every other layer-based tool did: `Mod+G` groups, `Mod+Shift+G`
  // ungroups. Two commands and not one toggle for the reason
  // `timeline/groupEligibility.ts` gives: their preconditions are not inverses.
  //
  // NOT `fireWhenEditing: false`, unlike the clipboard chords: no platform or
  // editor meaning is attached to Ctrl+G in a text field here, and the scope
  // gate below already stands the pair down everywhere but the timeline.
  groupSelected:          { defaultKeys: ["Mod+G"],        labelKey: "actions.group_selected", scope: TIMELINE_SELECTION },
  ungroupSelected:        { defaultKeys: ["Mod+Shift+G"],  labelKey: "actions.ungroup_selected", scope: TIMELINE_SELECTION },
  // Entering a Group ships UNBOUND. Its home is the pointer — a double-click on
  // the clip, a tab in the Dock's strip — and no shipping NLE has a key for it
  // to copy, so spending one from the budget would be inventing a convention.
  // It is catalogued anyway, which is what puts it in the palette, in the Edit
  // menu and in Settings → Keyboard for a user who wants to bind it;
  // `resolveEntries` simply emits no chord for an empty `defaultKeys`.
  //
  // There is no leaving half: a timeline Panel is one composition (ADR 0053),
  // so leaving is closing its tab or activating another — the Dock's own
  // gestures, which need no action of ours.
  openGroup:              { defaultKeys: [],               labelKey: "actions.open_group", scope: TIMELINE_SELECTION, configurable: false },
  // Adding to a Group ships UNBOUND for `openGroup`'s reason: it is pointer
  // first. You reach it by right-clicking the Group you mean, which is also the
  // only surface that can name that Group in the row
  // (`menu/CommandContextItem.tsx` owns that split). Catalogued anyway, so the
  // Edit menu and the palette carry it.
  addToGroup:             { defaultKeys: [],               labelKey: "actions.add_to_group", scope: TIMELINE_SELECTION, configurable: false },
  // The crossing addressed by NAMING a destination, unbound for the same reason
  // and one more: the act is incomplete without a destination, and a key can
  // carry none. Its home is the clip menu's *Move to… ›* submenu, where every
  // destination is a row; the catalogued form here means the ROOT — the one
  // destination a surface with no list can name unambiguously, which is why
  // this label says *Move to timeline* where the trigger says only *Move to…*
  // — and greys where the selection is already there
  // (`timeline/moveToCompositionEligibility.ts`).
  moveToComposition:      { defaultKeys: [],               labelKey: "actions.move_to_composition", scope: TIMELINE_SELECTION, configurable: false },
  // The selected clip supplies the source and the engine detects the language.
  autoCaptionSelected:    { defaultKeys: [],               labelKey: "actions.auto_caption_selected", scope: TIMELINE_SELECTION },
  // The label says *detect* because MEASURING is the half every pause recipe
  // shares — mark the pauses, tighten them, cut them out — and what to do with
  // them is decided in the section this opens, not by this row. The ellipsis is
  // that section: the press reveals a surface rather than committing anything.
  //
  detectPausesSelected:   { defaultKeys: [],               labelKey: "actions.detect_pauses_selected", scope: TIMELINE_SELECTION },
  // A vision pass can be expensive, so it has no default key.
  describeSelected:       { defaultKeys: [],               labelKey: "actions.describe_selected", scope: TIMELINE_SELECTION },
  // Review opens a Panel but acts on the timeline's primary selection.
  reviewShots:            { defaultKeys: [],               labelKey: "actions.review_shots", scope: TIMELINE_SELECTION },
  // `docs/features.md#links` — Ctrl/Cmd+L toggles the link on the current
  // selection, Premiere's Link: two or more unlinked layers link, a selection
  // inside one link unlinks it (`timeline/linkEligibility.ts` decides).
  // Handler lives in Timeline.tsx, while the complete selection itself is
  // renderer-global. Surfaced here so the Keyboard Shortcuts panel shows it
  // and the user can rebind.
  toggleLinkSelected:     { defaultKeys: ["Mod+L"],        labelKey: "actions.toggle_link_selected", scope: TIMELINE_SELECTION },
  // Link override — the held-`Alt` escape as a switch (`linkOverrideStore.ts`).
  // Reaper's *Grouping enabled* key; nothing else here claims `Alt+Shift+G`
  // (the audio slip family below takes `Alt+Shift+Arrow` and `Alt+Shift+S`).
  // Handled in App so the catalogue lists it, timeline-scoped because it only
  // changes what timeline gestures do.
  toggleLinkOverride:     { defaultKeys: ["Alt+Shift+G"],  labelKey: "actions.toggle_link_override", scope: TIMELINE_SELECTION },
  // Nudge — one key, two subjects: a keyframe selection moves by frames, and
  // with none armed the same key slips the selected audio's source (ADR 0038). The pair
  // of tiers serves both, because ONE SAMPLE is 0.042 px at the 2000 px/s zoom
  // ceiling — sample precision is unreachable by dragging, so keys and numbers
  // are the entry points, and a single-sample step alone would be unusable for
  // a real ~ms sync fix. Alt+Arrow is free (bare arrows are the playhead seek).
  // Repeatable so holding the key walks; each audio press steps by an INDEX, so
  // 10 000 presses out and back land on the original sample exactly.
  //
  // `TIMELINE_SELECTION` even though the audio slip alone would rather be
  // global — you slip sync while watching the preview — because the keyframe
  // subject is a timeline sub-selection whose Delete is already scoped, and one
  // key cannot be scoped for one of its subjects and not the other.
  nudgeBack:         { defaultKeys: ["Alt+ArrowLeft"],        labelKey: "actions.nudge_back",         hintKey: "hints.nudge_back",         repeatable: true, scope: TIMELINE_SELECTION },
  nudgeForward:      { defaultKeys: ["Alt+ArrowRight"],       labelKey: "actions.nudge_forward",      hintKey: "hints.nudge_forward",      repeatable: true, scope: TIMELINE_SELECTION },
  nudgeLargeBack:    { defaultKeys: ["Alt+Shift+ArrowLeft"],  labelKey: "actions.nudge_large_back",   hintKey: "hints.nudge_large_back",   repeatable: true, scope: TIMELINE_SELECTION },
  nudgeLargeForward: { defaultKeys: ["Alt+Shift+ArrowRight"], labelKey: "actions.nudge_large_forward", hintKey: "hints.nudge_large_forward", repeatable: true, scope: TIMELINE_SELECTION },
  // Zero the derived sync offset — the companion to the nudges, since the offset is
  // derived from the two source windows, with no field to reset.
  resyncAudioToVideo:      { defaultKeys: ["Alt+Shift+S"],          labelKey: "actions.resync_audio_to_video" },
  // Playhead movement — composition-frame grid. Repeatable so holding
  // the arrow steps continuously.
  seekFrameBack:     { defaultKeys: ["ArrowLeft"],         labelKey: "actions.seek_frame_back",     repeatable: true },
  seekFrameForward:  { defaultKeys: ["ArrowRight"],        labelKey: "actions.seek_frame_forward",  repeatable: true },
  seekSecondBack:    { defaultKeys: ["Shift+ArrowLeft"],   labelKey: "actions.seek_second_back",    repeatable: true },
  seekSecondForward: { defaultKeys: ["Shift+ArrowRight"],  labelKey: "actions.seek_second_forward", repeatable: true },
  // Edit-point navigation (Premiere-style ↑/↓): parks the playhead ON the
  // cut, which displays the incoming clip's first frame; one ← from there
  // shows the outgoing clip's last frame. See docs/data-model.md (boundary
  // semantics).
  seekPrevEdit:      { defaultKeys: ["ArrowUp"],           labelKey: "actions.seek_prev_edit",      repeatable: true },
  seekNextEdit:      { defaultKeys: ["ArrowDown"],         labelKey: "actions.seek_next_edit",      repeatable: true },
  seekStart:         { defaultKeys: ["Home"],              labelKey: "actions.seek_start" },
  seekEnd:           { defaultKeys: ["End"],               labelKey: "actions.seek_end" },
  // Timeline in/out points (`rangeStore.ts`) at the Premiere/Resolve key
  // positions. Bare letters, so they stay dead inside text fields. NOT
  // captureGlobal: unlike Space, `I`/`O` mean nothing to a focused button, so
  // there is no chrome control to win the key back from.
  //
  // Each is IDEMPOTENT — pressing `I` twice at one playhead leaves the same in
  // point — so neither is `repeatable`; holding the key marks nothing new.
  markIn:            { defaultKeys: ["I"],                 labelKey: "actions.mark_in" },
  markOut:           { defaultKeys: ["O"],                 labelKey: "actions.mark_out" },
  // Marker at the playhead, at the key every NLE gives it. Same shape as
  // `markIn`/`markOut` and for the same reasons: bare letter (dead in text
  // fields), not captureGlobal, deliberately UNSCOPED — the preview is where a
  // user watches, so a scoped M would be dead exactly where marking happens.
  // Not `repeatable`: the second press on a marked frame OPENS RENAME rather
  // than stacking a duplicate, so holding the key must not re-fire.
  addMarkerAtPlayhead: { defaultKeys: ["M"],               labelKey: "actions.add_marker_at_playhead" },
  // The user's own tack over a range they drag (ADR 0185): `N` arms the next
  // timeline press (`timeline/TackDragOverlay.tsx`), once. Bare letter like
  // `M`, unscoped for the same reason, and not repeatable: arming twice is
  // still one drag.
  dragNewTack:       { defaultKeys: ["N"],                 labelKey: "actions.drag_new_tack" },
  // Walking the marks, at Premiere's pairing for it. UNSCOPED for the reason
  // `M` is: you step between marks while WATCHING, so a timeline-scoped binding
  // would be dead exactly where the walk is used. WHICH composition gets walked
  // is answered by reading focus at press time (`state/navigation.ts`), never by
  // a registration scope.
  //
  // Repeatable, unlike `M`: neither direction has a second-press meaning to
  // re-arm, and the walk does not wrap, so a held key stops at the end of the
  // list instead of cycling.
  //
  // `fireWhenEditing: false` on the chord half ONLY, and it is what keeps the
  // pair symmetric rather than what makes it asymmetric: Shift-only reads as
  // typing and stands down in a text field already, so without this its partner
  // would be the one key of the two that moves the film while you name a marker.
  // The Group chords go without it because their scope gate stands them down;
  // walking marks is deliberately unscoped, so it has no other gate to inherit.
  seekPrevMarker:    { defaultKeys: ["Mod+Shift+M"],       labelKey: "actions.seek_prev_marker",    repeatable: true, fireWhenEditing: false },
  seekNextMarker:    { defaultKeys: ["Shift+M"],           labelKey: "actions.seek_next_marker",    repeatable: true },
  // Walking the changed ranges (ADR 0169; `agent/rangeWalk.ts`): the ↑/↓ of
  // edit points with Alt, since Alt+←/→ are the nudges. Unscoped and
  // repeatable for the marker walk's reasons above — reviewing is watching —
  // and it does not wrap either. Unlike a review focus, a walk seeks.
  //
  // `fireWhenEditing: false` because a chord otherwise fires in a text field,
  // where Alt+↑/↓ is the platform's own paragraph move.
  seekPrevChangedRange: { defaultKeys: ["Alt+ArrowUp"],    labelKey: "actions.seek_prev_changed_range", repeatable: true, fireWhenEditing: false },
  seekNextChangedRange: { defaultKeys: ["Alt+ArrowDown"],  labelKey: "actions.seek_next_changed_range", repeatable: true, fireWhenEditing: false },
  // Play the focused changed range, or the one under or after the playhead,
  // and pause after it: Space's twin, so `captureGlobal` for Space's reason —
  // a focused button (the panel's range bar) would otherwise take the key.
  // Not repeatable: a held key would restart the play on every repeat.
  playChangedRange:  { defaultKeys: ["Shift+Space"],       labelKey: "actions.play_changed_range",  captureGlobal: true },
  // Confirm the focused range, or take the mark back (ADR 0195): Enter of
  // the Alt family that walks the ranges. A play never confirms, so this and
  // the heading's ring are the only ways. Not in a text field, where
  // Alt+Enter may be the platform's own.
  toggleConfirmChangedRange: { defaultKeys: ["Alt+Enter"], labelKey: "actions.toggle_confirm_changed_range", fireWhenEditing: false },
  clearRange:        { defaultKeys: ["Alt+X"],             labelKey: "actions.clear_range" },
  // Global search palette. A chord, so it fires while a text input is
  // focused (default chord behavior) — expected for a Spotlight-style UI.
  openSearchPalette: { defaultKeys: ["Mod+K"], labelKey: "actions.open_search" },
  // App preferences, at the Mac convention. Catalogued rather than hard-wired
  // into the macOS App menu that projects it, so the chord is rebindable,
  // listed in Settings → Keyboard, and the same on every platform.
  openSettings: { defaultKeys: ["Mod+Comma"], labelKey: "actions.settings" },
  addColorLayer: { defaultKeys: [], labelKey: "actions.add_color_layer", fireWhenEditing: false },
  addTextLayer: { defaultKeys: [], labelKey: "actions.add_text_layer", fireWhenEditing: false },
  openMotifPicker: { defaultKeys: [], labelKey: "actions.motifs", fireWhenEditing: false, configurable: false },
  openAgentPanel: { defaultKeys: [], labelKey: "actions.open_agent_panel", fireWhenEditing: false },
  enterAgentMode: { defaultKeys: [], labelKey: "actions.enter_agent_mode", fireWhenEditing: false },
  createCheckpoint: { defaultKeys: [], labelKey: "actions.create_checkpoint", fireWhenEditing: false },
  moveToNewTrack: { defaultKeys: [], labelKey: "actions.move_to_new_track", scope: TIMELINE_SELECTION, fireWhenEditing: false },
  toggleMarkersVisible: { defaultKeys: [], labelKey: "actions.toggle_markers_visible", scope: TIMELINE_SELECTION, fireWhenEditing: false },
  applyDefaultTransition: { defaultKeys: [], labelKey: "actions.apply_default_transition", scope: TIMELINE_SELECTION, fireWhenEditing: false },
  openVoiceoverDialog: { defaultKeys: [], labelKey: "actions.open_voiceover", fireWhenEditing: false },
  recordScreen: { defaultKeys: [], labelKey: "actions.record_screen", fireWhenEditing: false },
  checkPortability: { defaultKeys: [], labelKey: "actions.check_portability", fireWhenEditing: false, configurable: false },
  projectTrust: { defaultKeys: [], labelKey: "actions.project_trust", fireWhenEditing: false, configurable: false },
  packProject: { defaultKeys: [], labelKey: "actions.pack_project", fireWhenEditing: false, configurable: false },
  openProject: { defaultKeys: [], labelKey: "actions.open_project", fireWhenEditing: false },
  fitLayerToFrame: { defaultKeys: [], labelKey: "layer_scale.fit", scope: ["preview", "timeline"], fireWhenEditing: false },
  fillLayerFrame: { defaultKeys: [], labelKey: "layer_scale.fill", scope: ["preview", "timeline"], fireWhenEditing: false },
  restoreLayerSize: { defaultKeys: [], labelKey: "layer_scale.original", scope: ["preview", "timeline"], fireWhenEditing: false },
  editCrop: { defaultKeys: [], labelKey: "crop.edit", scope: ["preview", "timeline"], fireWhenEditing: false },
  resetCrop: { defaultKeys: [], labelKey: "crop.reset", scope: ["preview", "timeline"], fireWhenEditing: false },
  toggleSafeAreaGuides: { defaultKeys: [], labelKey: "actions.toggle_safe_area_guides", scope: ["preview"], fireWhenEditing: false },
  togglePreviewGrid: { defaultKeys: [], labelKey: "actions.toggle_preview_grid", scope: ["preview"], fireWhenEditing: false },
  togglePreviewSnap: { defaultKeys: [], labelKey: "actions.toggle_preview_snap", scope: ["preview"], fireWhenEditing: false },
  centerHorizontally: { defaultKeys: [], labelKey: "actions.center_horizontally", scope: ["preview", "timeline"], fireWhenEditing: false },
  centerVertically: { defaultKeys: [], labelKey: "actions.center_vertically", scope: ["preview", "timeline"], fireWhenEditing: false },
  toggleTailSnap: { defaultKeys: [], labelKey: "actions.toggle_tail_snap", scope: TIMELINE_SELECTION, fireWhenEditing: false },
  toggleTacksShown: { defaultKeys: [], labelKey: "actions.toggle_tacks_shown", scope: TIMELINE_SELECTION, fireWhenEditing: false },
  toggleChangesShown: { defaultKeys: [], labelKey: "actions.toggle_changes_shown", scope: TIMELINE_SELECTION, fireWhenEditing: false },
  addTack: { defaultKeys: [], labelKey: "actions.add_tack", fireWhenEditing: false },
  setPlaybackResolutionFull: { defaultKeys: [], labelKey: "actions.playback_resolution_full", scope: ["preview"], fireWhenEditing: false },
  setPlaybackResolutionHalf: { defaultKeys: [], labelKey: "actions.playback_resolution_half", scope: ["preview"], fireWhenEditing: false },
  setPlaybackResolutionQuarter: { defaultKeys: [], labelKey: "actions.playback_resolution_quarter", scope: ["preview"], fireWhenEditing: false },
  cyclePlaybackResolution: { defaultKeys: [], labelKey: "actions.playback_resolution_cycle", scope: ["preview"], fireWhenEditing: false },
  previewZoomIn: { defaultKeys: [], labelKey: "actions.preview_zoom_in", scope: ["preview"], fireWhenEditing: false },
  previewZoomOut: { defaultKeys: [], labelKey: "actions.preview_zoom_out", scope: ["preview"], fireWhenEditing: false },
  submitTack: { defaultKeys: ["Ctrl+Enter", "Cmd+Enter"], labelKey: "keybindings.submit_tack", widget: "tackCompose", configurable: false },
  replyToTack: { defaultKeys: ["Ctrl+Enter", "Cmd+Enter"], labelKey: "keybindings.reply_tack", widget: "tackReply", configurable: false },
  finishInlineText: { defaultKeys: ["Ctrl+Enter", "Cmd+Enter"], labelKey: "keybindings.finish_text", widget: "inlineText", configurable: false },
  pickFromScreen: { defaultKeys: ["S", "Shift+S"], labelKey: "keybindings.pick_screen", widget: "picker", configurable: false },
  stopScreenRecording: { defaultKeys: ["Mod+Alt+R"], labelKey: "keybindings.stop_recording", system: true },
};

export const ACTION_IDS = Object.keys(ACTION_DEFS) as ActionId[];

export function isConfigurableAction(id: ActionId): boolean {
  return ACTION_DEFS[id].configurable !== false;
}

export const CONFIGURABLE_ACTION_IDS: readonly ActionId[] = ACTION_IDS.filter(isConfigurableAction);
