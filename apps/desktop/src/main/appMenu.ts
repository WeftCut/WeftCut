// The macOS application menu, built explicitly so Electron's default one — which
// ships Cmd+R reload and Alt+Cmd+I DevTools to end users — never goes live.
//
// Owns the STRUCTURE and nothing else: which action ids appear, in what order,
// in which submenu, plus every role item. Labels and accelerators arrive from
// the renderer as a `MenuProjection` (src/shared/menu.ts owns that contract).
// Windows/Linux install no menu at all — see inputPolicy.ts. Why any of this:
// ADR 0031.
//
// Pure — `electron` TYPES only, no runtime import — so the shape is testable
// without a BrowserWindow. Installation lives in src/main/index.ts.
import type { MenuItemConstructorOptions } from 'electron'

export { toElectronAccelerator } from '../shared/chords.js'
import { toElectronAccelerator } from '../shared/chords.js'
import {
  DEFAULT_MENU_LABELS,
  MENU_ACTION_IDS,
  MENU_LABEL_KEYS,
  type MenuActionId,
  type MenuActionProjection,
  type MenuLabelKey,
  type MenuProjection,
} from '../shared/menu.js'

/// Roles that must never appear in a shipped menu. Developer affordances live
/// in `hardenWindow`'s `before-input-event` seam instead, gated on `isDev`, so
/// dev and prod share one code path on every platform (ADR 0031).
/// Compared case-insensitively: Electron lowercases `role` on the live
/// MenuItem, while a template spells it camelCase.
export const FORBIDDEN_MENU_ROLES = ['reload', 'forceReload', 'toggleDevTools'] as const

export interface AppMenuDeps {
  /// The renderer's latest projection, or null before its first sync — the
  /// menu installed at `app.whenReady`, when no window has painted yet.
  projection: MenuProjection | null
  /// Run an action id in the renderer. Same actions the in-app menu bar and
  /// `useShortcuts` run: one handler map, three call sites.
  dispatch: (actionId: MenuActionId, byAccelerator: boolean) => void
  /// macOS shows the app's own name as the first menu's title whatever we pass;
  /// supplied so the template says what will actually appear.
  appName: string
}

export function buildApplicationMenuTemplate(deps: AppMenuDeps): MenuItemConstructorOptions[] {
  const label = (key: MenuLabelKey): string =>
    deps.projection?.labels[key] ?? DEFAULT_MENU_LABELS[key]

  const file = fileSubmenu(deps)

  return [
    // Hand-built for one reason: `role: 'appMenu'` has no Settings slot. Every
    // other entry stays a role, so About/Services/Hide/Quit keep AppKit's
    // behaviour and placement.
    {
      label: deps.appName,
      submenu: sections([
        [{ role: 'about' }],
        item(deps, 'openSettings'),
        [{ role: 'services' }],
        [{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }],
        [{ role: 'quit' }],
      ]),
    },
    // Absent until the renderer reports a surface that can run these — see
    // `fileSubmenu`. No Close Window item: Cmd+W belongs to `closeProject`
    // ("Save and Close"), the app's own action on every platform.
    ...(file.length > 0 ? [{ label: label('menu.file'), submenu: file }] : []),
    // LANDMINE: take a role whole or omit it. `accelerator: ''` silently kills
    // the role's native behaviour and `registerAccelerator: false` is ignored on
    // macOS, so there is no way to keep this menu's clipboard items while
    // freeing their chords — and no need to
    // (docs/notes/electron-chromium-behavior.md).
    { role: 'editMenu' },
    // LANDMINE: never `role: 'viewMenu'` — it re-adds Reload and DevTools.
    // Fullscreen is the one View item Mac convention expects; the in-app View
    // menu (workspace profiles) stays renderer-only and stays primary, since
    // `.app-header` is visible in fullscreen and this bar is not.
    { label: label('menu.view'), submenu: [{ role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
  ]
}

/// File, mirroring the in-app File menu's order and grouping. Settings is the
/// deliberate exception — it moves to the App menu on macOS.
function fileSubmenu(deps: AppMenuDeps): MenuItemConstructorOptions[] {
  return sections([
    item(deps, 'importMedia'),
    [...item(deps, 'save'), ...item(deps, 'saveAs'), ...item(deps, 'closeProject')],
    item(deps, 'export'),
  ])
}

/// One projected action, or nothing when the current renderer surface cannot
/// run it. Returned as a list so callers can splice it into a section without
/// a null check — and so an absent action collapses its separator too.
function item(deps: AppMenuDeps, actionId: MenuActionId): MenuItemConstructorOptions[] {
  const projected: MenuActionProjection | undefined = deps.projection?.actions[actionId]
  if (!projected) return []
  const accelerator = toElectronAccelerator(projected.keys[0] ?? '')
  return [
    {
      label: projected.label,
      // The accelerator does not make this item the chord's handler: the
      // renderer sees the chord first and its `preventDefault()` suppresses this
      // item, so `click` runs only for a mouse pick or a chord the renderer let
      // through. Measured for custom items as well as roles
      // (docs/notes/electron-chromium-behavior.md) — the whole design rests on
      // it. Omitted rather than empty when the chord has no Electron spelling.
      ...(accelerator ? { accelerator } : {}),
      click: (_item, _window, event) => deps.dispatch(actionId, event.triggeredByAccelerator === true),
    },
  ]
}

/// Join non-empty groups with separators. Groups exist so an omitted action
/// cannot leave a doubled or leading separator behind.
function sections(groups: MenuItemConstructorOptions[][]): MenuItemConstructorOptions[] {
  const present = groups.filter((g) => g.length > 0)
  return present.flatMap((group, i) =>
    i === 0 ? group : [{ type: 'separator' as const }, ...group],
  )
}

/// Validate a projection arriving over IPC. The payload is renderer-authored,
/// so main treats it as untrusted input: unknown action ids, non-string labels
/// and malformed key lists are dropped, and anything structurally wrong
/// degrades to an empty projection (a bare role menu) rather than throwing
/// inside `Menu.buildFromTemplate`.
export function sanitizeMenuProjection(raw: unknown): MenuProjection {
  const out: MenuProjection = { actions: {}, labels: {} }
  if (typeof raw !== 'object' || raw === null) return out
  const { actions, labels } = raw as { actions?: unknown; labels?: unknown }

  if (typeof actions === 'object' && actions !== null) {
    for (const id of MENU_ACTION_IDS) {
      const entry = (actions as Record<string, unknown>)[id]
      if (typeof entry !== 'object' || entry === null) continue
      const { label, keys } = entry as { label?: unknown; keys?: unknown }
      if (typeof label !== 'string' || label === '') continue
      out.actions[id] = {
        label,
        keys: Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [],
      }
    }
  }

  if (typeof labels === 'object' && labels !== null) {
    for (const key of MENU_LABEL_KEYS) {
      const value = (labels as Record<string, unknown>)[key]
      if (typeof value === 'string' && value !== '') out.labels[key] = value
    }
  }

  return out
}
