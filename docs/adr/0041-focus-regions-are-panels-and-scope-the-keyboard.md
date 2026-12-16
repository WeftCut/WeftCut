---
status: accepted
---

# A focus region is a Panel, DOM focus always lands on one, and that is what scopes the keyboard

Date: 2026-08-05

## Context

No main surface was focusable, so focus was either parked on a text field the
user had visually left or dropped on `<body>`, where nothing owned the keyboard.
Gesture handlers (gizmo, curve graph, transition chip, splitters, layer block)
correctly call `preventDefault()` on `pointerdown`; a cancelled `pointerdown`
suppresses the compatibility `mousedown` whose default moves focus, so clicking a
gizmo never blurred — and never committed — the field being typed in. Four ad-hoc
mechanisms (`captureGlobal`/`fireWhenEditing`, racing capture-phase Delete
listeners, selection mutual exclusion, blur-to-body) answered "who owns this
key", and the Delete listeners had drifted (one ignored text fields and ate the
keystroke).

## Decision

- **A region is a dock Panel root**: `tabIndex={-1}` + `data-focus-region={kind}`
  in `WeftCutPanelRenderer` (`workspace/DockWorkspace.tsx`). Separate from
  `data-panel-kind`, which tabs also carry. `-1` keeps regions out of the Tab
  order; their focus ring is suppressed (Dockview's active-group tab already
  shows ownership).
- **Release = a capture-phase `pointerdown` on `window`** (`useFocusRegions`,
  mounted once in `main.tsx`) that focuses the region when the press lands on
  non-focusable Panel content. Only window capture runs before the gesture
  handlers' `preventDefault()` (React's root listeners are later). Focusing the
  region, not `blur()`, gives the keyboard a real owner; the field's blur-commit
  follows from the native focus transfer.
- **`data-focus-group`** marks a composite field (`AppInput`'s clear button,
  `AppTimecodeField` segments, number steppers) so a press inside it is not
  "outside the field" — otherwise every timecode segment click would commit.
- **Escape in a field** reverts (widget-owned: `AppNumberField` restores
  `lastCommitted`; `AppInput`/`AppTimecodeField` take `onCancel`) and releases
  (always). The release is deferred with `setTimeout(0)`: a blur landing before
  the field's own Escape handler would commit the discarded value, and a
  microtask is too early because Chromium can checkpoint microtasks between the
  window capture listener and React's root listener. Inside a dialog, menu or
  listbox Escape closes the widget instead.
- **`ActionDef.scope?: readonly PanelKind[]`** gates dispatch on `activeRegion`,
  **strictly**: a scoped action yields (without `preventDefault`) whenever the
  region is not listed, `null` included. `activeRegion` is the last `focusin`
  region and does not reset on `focusout`; `null` means focus left every Panel.
  Unscoped = global.
- **A scope exists so one key can mean different things in different Panels**,
  not to record where an action shows its effect. Snapping (timeline, preview),
  preview zoom, the `Alt+Arrow` nudges (timeline: they move in time) and the
  selection keys (`CLIP_SELECTION`: timeline and preview, since Delete in the
  Media Pool or the Marker Panel reads as that Panel's own items) have one.
  Everything with a single meaning is global, split, grouping, links, fitting,
  crop and view aids included: scoping those only made the user click back to a
  Panel first.
- **The agent view runs an allow-list** (`commands/agentView.ts`). It shows no
  timeline, and a global edit would change clips the user cannot see.
- A chord can serve several commands only when the commands have disjoint
  focus contexts. The active Panel then identifies a single owner.
  Application and system shortcuts overlap every context. The exception is
  declared: a global action names its counterpart in one Panel (`yieldsTo`),
  and there the counterpart runs. Timeline zoom yields to the preview's zoom.
- A key in force only while one control has the keyboard (`Ctrl+Enter` in a
  text field, `S` while picking a colour) is that control's own
  (`localKey` in `shortcuts/match.ts`), outside `ACTION_DEFS`: it cannot be
  rebound, is not listed, and reserves nothing. A text field sees every key
  before the dispatcher, `captureGlobal` actions included.
- `ACTION_DEFS` holds exactly the commands a user can assign a key to. A command
  that takes none (`commands/keylessCommands.ts`) and Escape restoring a
  maximized Panel (`workspace/useEscapeRestoresPanel.ts`) are outside it.
- Both deletion commands read the selection at dispatch. A transition or
  keyframe selection takes the configured key and has no span to ripple.
- `focus/focusRegion.ts` must not import `panelRegistry` (it pulls in i18n and
  breaks suites that partially mock `react-i18next`).

## Consequences

- No gesture handler participates in releasing focus, so new ones cannot
  reintroduce the parked-field bug.
- Tests rendering a Panel component in isolation must declare the region before
  driving a scoped shortcut; a lenient gate would be untestable there.
- Delete with the Attribute/Effect panel focused does nothing (Premiere/Resolve
  are strict too); widening `CLIP_SELECTION` is a one-line change.
- Dockview's `activePanel` (tab activation) and `activeRegion` (keyboard owner)
  stay independent; coupling them would let a tab click steal a field mid-edit.
- Dragging a native scrollbar releases (and commits) a field; wheel does not.
- Gates: `focus/useFocusRegions.test.tsx`, `timeline/TransitionUi.test.tsx`,
  `shortcuts/useShortcuts.test.tsx`, `e2e/electron/focus-regions.spec.ts` (real
  click and cancelled `pointerdown`, which jsdom cannot model).
