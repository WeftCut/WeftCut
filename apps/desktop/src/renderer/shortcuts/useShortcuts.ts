import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { ACTION_DEFS, MONITOR_ACTION_IDS, type ActionId } from "./defs";
import {
  isCompositionKey,
  isEditableTarget,
  isInTransientWidget,
  matchEvent,
  parseBinding,
  typesNothing,
  type ParsedBinding,
} from "./match";
import { emit } from "../bridge/events";
import { logEmit } from "../ipc";
import { SLOW_OP_MS } from "../../shared/tuning";
import { describeRefusal } from "../errors/tryMutate";
import { usePickSessionStore } from "../colorpick/pickColor";
import { activeRegion } from "../focus/focusRegionStore";
import type { PanelKind } from "../workspace/panelRegistry";

/// What a synchronous command can say it did, in place of its generic
/// `Shortcut` row: a walk names where it landed, or that there was nowhere
/// left to go. Still one row per dispatch.
export interface CommandOutcome {
  message: string;
  i18n_key: string;
  i18n_args?: Record<string, unknown>;
}
export type Handler = () => void | CommandOutcome | Promise<void>;
export type HandlerMap = Partial<Record<ActionId, Handler>>;
export type OverrideMap = Partial<Record<ActionId, string[]>>;

interface ResolvedEntry {
  id: ActionId;
  chord: string;
  parsed: ParsedBinding;
  fireWhenEditing: boolean;
  repeatable: boolean;
  captureGlobal: boolean;
  /// `null` ⇒ global. See `ActionDef.scope`.
  scope: readonly PanelKind[] | null;
}

function resolveEntries(overrides: OverrideMap): ResolvedEntry[] {
  const out: ResolvedEntry[] = [];
  for (const id of Object.keys(ACTION_DEFS) as ActionId[]) {
    const def = ACTION_DEFS[id];
    if (def.system) continue;
    const keys = overrides[id] ?? def.defaultKeys;
    for (const k of keys) {
      try {
        const parsed = parseBinding(k);
        out.push({
          id,
          parsed,
          chord: k,
          // The per-action override wins when present.
          fireWhenEditing: def.fireWhenEditing ?? typesNothing(parsed),
          repeatable: def.repeatable ?? false,
          captureGlobal: def.captureGlobal ?? false,
          scope: def.scope ?? null,
        });
      } catch (e) {
        console.warn(
          `shortcuts: ignoring invalid binding "${k}" for ${id}:`,
          e,
        );
      }
    }
  }
  return out;
}

interface UseShortcutsOptions {
  handlers?: HandlerMap;
  receive?: boolean;
  /// Run as the Performance Monitor's dispatcher: send `MONITOR_ACTION_IDS` to
  /// the editor window and leave every other key alone.
  forward?: boolean;
  lookup?: (id: ActionId) => Handler | undefined;
  /// Per-user remappings, loaded from the backend. Missing entries fall
  /// back to `ACTION_DEFS[id].defaultKeys`. Pass a stable identity
  /// (state / memoized) so the listener doesn't churn each render.
  overrides?: OverrideMap;
  /// Suspend the global dispatcher. The Keyboard Shortcuts panel sets
  /// this while a "press a key…" capture chip is active so the user's
  /// chord doesn't accidentally fire the bound action mid-rebind.
  disabled?: boolean;
}

const EMPTY_OVERRIDES: OverrideMap = {};

/// AppDialog stays mounted exactly while open. Focus can fall back to the
/// document between controls, even while the modal still owns the keyboard.
///
/// Shared with the macOS native menu (`menu/nativeMenu.ts`) because the two
/// entry points fail differently: the dispatcher below stands down by returning
/// WITHOUT `preventDefault()`, which is exactly what lets an unconsumed chord
/// fall through to a native menu accelerator. Without this guard on both sides,
/// suspending the dispatcher would hand the action to the menu instead of
/// dropping it.
export function appActionsSuspended(): boolean {
  return usePickSessionStore.getState().session !== null ||
    (typeof document !== "undefined" &&
      (document.getElementsByClassName("app-dialog").length > 0 ||
       isInTransientWidget(document.activeElement) ||
       document.activeElement?.closest("[data-inline-text-editor],.kbd-capture") != null));
}

/// One dispatcher per window. Transport gets capture priority over focused
/// buttons. Editing and transient surfaces keep ownership in both phases.
export function useShortcuts({
  handlers,
  receive = false,
  forward = false,
  lookup,
  overrides = EMPTY_OVERRIDES,
  disabled,
}: UseShortcutsOptions): void {
  const handlersRef = useRef({ handlers, lookup });
  const disabledRef = useRef<boolean>(!!disabled);

  useLayoutEffect(() => {
    handlersRef.current = { handlers, lookup };
    disabledRef.current = !!disabled;
  }, [handlers, lookup, disabled]);

  const entries = useMemo(() => resolveEntries(overrides), [overrides]);

  useEffect(() => {
    const handler = (id: ActionId) => {
      const { lookup, handlers } = handlersRef.current;
      return lookup ? lookup(id) : handlers?.[id];
    };
    const dispose = receive ? window.api?.on?.("shortcuts:run", (payload) => {
      if (disabledRef.current || appActionsSuspended()) return;
      const { id, chord } = payload as { id: ActionId; chord: string };
      if (!entries.some(entry => entry.id === id && MONITOR_ACTION_IDS.has(id) && entry.chord === chord)) return;
      const fn = handler(id);
      if (fn) runWithLogging(id, fn);
    }) : undefined;
    const captureEntries = entries.filter((e) => e.captureGlobal);
    const bubbleEntries = entries.filter((e) => !e.captureGlobal);

    // Physical keys whose keydown this instance consumed. The paired keyup
    // must be consumed too: Base UI Switch/Checkbox render non-native
    // elements (nativeButton=false → <span role="switch">) that activate
    // from Base UI's own keyup handler WITHOUT checking whether the keydown
    // was prevented — a keyup that escapes toggles the focused control on
    // top of the action that consumed the press.
    const consumedCodes = new Set<string>();
    // `code` identifies the physical key across the down/up pair even if
    // modifiers change mid-hold; synthetic events (jsdom) may omit it.
    const codeOf = (e: KeyboardEvent) => e.code || `key:${e.key.toLowerCase()}`;

    function dispatch(e: KeyboardEvent, candidates: ResolvedEntry[]): void {
      if (disabledRef.current || e.defaultPrevented || isCompositionKey(e)) return;
      // Color-pick session = modal: the overlay owns the keyboard (Esc/S); every
      // app shortcut — including captureGlobal ones registered before the
      // overlay's listener — must stay dead until the session settles.
      if (appActionsSuspended()) return;
      const editing = isEditableTarget(e.target);
      const inWidget = isInTransientWidget(e.target);
      const region = activeRegion();
      for (const entry of candidates) {
        if (forward && !MONITOR_ACTION_IDS.has(entry.id)) continue;
        if (entry.scope && (region === null || !entry.scope.includes(region))) continue;
        if (!matchEvent(entry.parsed, e)) continue;
        // Yield to the focused context: text editors (unless the action opts
        // into firing while editing) and open transient widgets that own the
        // key. Returning without `preventDefault` lets the widget handle it.
        if (editing && !entry.fireWhenEditing) return;
        if (inWidget) return;
        const fn = forward ? undefined : handler(entry.id);
        if (!forward && !fn) return;
        e.preventDefault();
        e.stopPropagation();
        consumedCodes.add(codeOf(e));
        // Auto-repeat of a non-repeatable action is consumed WITHOUT
        // re-firing. An unprevented repeat keydown would reach the focused
        // control and re-arm a native button's Space activation (:active,
        // then click on keyup) — toggling the control on top of the action
        // that consumed the first press.
        if (e.repeat && !entry.repeatable) return;
        if (fn) runWithLogging(entry.id, fn);
        else void emit("shortcuts:run", { id: entry.id, chord: entry.chord });
        return;
      }
    }

    const onKeyCapture = (e: KeyboardEvent) => {
      // LANDMINE: AppKit can omit the main keyup while Command is down.
      if (!e.repeat) consumedCodes.delete(codeOf(e));
      // Capture beats a focused button, never a text field: the field answers
      // its own keys first (Ctrl+Enter sends a reply), whatever they are bound to.
      if (!isEditableTarget(e.target)) dispatch(e, captureEntries);
    };
    const onKey = (e: KeyboardEvent) =>
      dispatch(e, isEditableTarget(e.target) ? entries : bubbleEntries);
    const onKeyUpCapture = (e: KeyboardEvent) => {
      if (consumedCodes.delete(codeOf(e))) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    // Alt-Tab away mid-hold loses the keyup; a stale entry would silently
    // eat the next unrelated press of that key after refocus.
    const onWindowBlur = () => consumedCodes.clear();
    window.addEventListener("keydown", onKeyCapture, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUpCapture, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      dispose?.();
      window.removeEventListener("keydown", onKeyCapture, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUpCapture, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [entries, forward, receive]);
}

const commandRunListeners = new Set<(id: string) => void>();

/// Told the id of every command the user dispatches, from whatever surface,
/// once its handler has been entered: a walkthrough step that points at a
/// command moves on when the user runs it (`walkthrough/WalkthroughLayer`).
export function subscribeCommandRuns(told: (id: string) => void): () => void {
  commandRunListeners.add(told);
  return () => {
    commandRunListeners.delete(told);
  };
}

/// ActionId flavor of `runCommandWithLogging`: label resolved from the
/// catalogue. Exported for the macOS native menu (`menu/nativeMenu.ts`), which
/// dispatches the same actions through the same handler map — a menu-chosen
/// Save must log exactly like the Cmd+S that would otherwise have run it.
export function runWithLogging(actionId: ActionId, fn: Handler) {
  runCommandWithLogging(actionId, ACTION_DEFS[actionId].labelKey, fn);
}

/// Run a command handler with its result in the activity log — the funnel
/// behind the invariant "one dispatch → one `Shortcut` row, whatever surface
/// invoked it". The keyboard dispatcher above and the native menu enter via
/// `runWithLogging`; every other surface (palette, in-app menu bar, Quick
/// Actions) enters via the command registry, which wraps each `CommandDef.run`
/// in this (`commands/registry.ts`). `id` is not always an `ActionId` — the
/// registry also carries menu-only command ids — so the label key travels as
/// an argument instead of an `ACTION_DEFS` lookup.
///
/// Three flavors of entry per dispatch:
///   * Synchronous handler → one `Info` entry on completion.
///   * Async handler resolving inside `SLOW_OP_MS` → one `Info` entry on
///     completion. No "Started" — saves a row for the common case.
///   * Async handler still running at `SLOW_OP_MS` → emit a `Started` entry
///     (shared `op_id`), then a final `Ok` / `Err` entry when it
///     resolves.
///
/// Errors always emit at `Error` level, regardless of timing.
export function runCommandWithLogging(
  id: string,
  labelKey: string,
  fn: Handler,
) {
  let result: void | CommandOutcome | Promise<void>;
  try {
    result = fn();
  } catch (err) {
    emitActionFailure(id, labelKey, err);
    return;
  }
  for (const told of commandRunListeners) told(id);
  if (!result || typeof (result as Promise<void>).then !== "function") {
    const outcome = result as CommandOutcome | undefined;
    void logEmit({
      level: "info",
      category: { kind: "Shortcut" },
      source: { kind: "User" },
      message: outcome?.message ?? `Shortcut: ${id}`,
      i18n_key: outcome?.i18n_key ?? "log.shortcut_ok",
      i18n_args: outcome ? { actionId: id, label_key: labelKey, ...outcome.i18n_args } : { actionId: id, label_key: labelKey },
    });
    return;
  }
  const opId = makeOpId();
  let resolved = false;
  const startedTimer = window.setTimeout(() => {
    if (resolved) return;
    void logEmit({
      level: "info",
      category: { kind: "Shortcut" },
      source: { kind: "User" },
      message: `Shortcut: ${id}`,
      op_id: opId,
      op_state: { state: "Started" },
      i18n_key: "log.shortcut_started",
      i18n_args: { actionId: id, label_key: labelKey },
    });
  }, SLOW_OP_MS);
  (result as Promise<void>).then(
    () => {
      resolved = true;
      window.clearTimeout(startedTimer);
      void logEmit({
        level: "info",
        category: { kind: "Shortcut" },
        source: { kind: "User" },
        message: `Shortcut: ${id}`,
        op_id: opId,
        op_state: { state: "Ok" },
        i18n_key: "log.shortcut_ok",
        i18n_args: { actionId: id, label_key: labelKey },
      });
    },
    (err) => {
      resolved = true;
      window.clearTimeout(startedTimer);
      emitActionFailure(id, labelKey, err, opId);
    },
  );
}

/// One failed dispatch → one log entry. A structured refusal renders as its
/// curated/generic line (suppressed no-ops like NothingToUndo land at Debug —
/// a native NLE does nothing on an empty undo); anything else keeps the raw
/// `String(err)` framing. `opId` is set when a Started entry may already be
/// out — the terminal `op_state` must follow even for a Debug line, or the
/// console shows the op as running for the rest of the session.
function emitActionFailure(
  id: string,
  labelKey: string,
  err: unknown,
  opId?: string,
) {
  const refusal = describeRefusal(err);
  if (refusal) {
    void logEmit({
      level: refusal.level,
      category: { kind: "Shortcut" },
      source: { kind: "User" },
      message: refusal.message,
      ...(refusal.i18n_key
        ? { i18n_key: refusal.i18n_key, i18n_args: refusal.i18n_args ?? null }
        : {}),
      ...(opId ? { op_id: opId, op_state: { state: "Err" as const } } : {}),
      details: { action: id, error: refusal.error },
    });
    return;
  }
  void logEmit({
    level: "error",
    category: { kind: "Shortcut" },
    source: { kind: "User" },
    message: `Shortcut ${id} failed: ${String(err)}`,
    ...(opId ? { op_id: opId, op_state: { state: "Err" as const } } : {}),
    i18n_key: "log.shortcut_failed",
    i18n_args: { actionId: id, label_key: labelKey, error: String(err) },
  });
}

/// RFC 4122 UUID. Required because the backend's `LogEntryInput.op_id`
/// deserializes as `Option<Uuid>`; a non-UUID string would fail
/// `log_emit` and silently lose the async-path Started/Ok entries.
/// Chromium/Electron ships `crypto.randomUUID`, so no polyfill is needed.
function makeOpId(): string {
  return crypto.randomUUID();
}
