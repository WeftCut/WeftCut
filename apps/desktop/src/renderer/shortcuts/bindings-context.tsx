import { createContext, useContext, useMemo, type ReactNode } from "react";
import { isCompositionKey, matchEvent, parseBinding } from "./match";
import type { WidgetAction } from "../../shared/shortcutDefs";
import { resolveBindings, type EffectiveBindings } from "../../shared/shortcutPolicy";
import { ACTION_DEFS, type ActionId } from "./defs";
import type { OverrideMap } from "./useShortcuts";

// Read-only view of the effective bindings (defaults overlaid with
// user overrides) for every action. Consumers — menus, the quick-actions
// strip, the search palette — read through `useEffectiveBindings(id)` so
// the displayed shortcut and the bound key cannot drift.

interface BindingsContextValue {
  effective: Record<ActionId, string[]>;
}

const BindingsContext = createContext<BindingsContextValue | null>(null);

interface ProviderProps {
  overrides: OverrideMap;
  children: ReactNode;
}

export function ShortcutBindingsProvider({
  overrides,
  children,
}: ProviderProps) {
  const value = useMemo<BindingsContextValue>(
    () => ({ effective: resolveBindings(overrides) }),
    [overrides],
  );
  return (
    <BindingsContext.Provider value={value}>
      {children}
    </BindingsContext.Provider>
  );
}

const DEFAULT_EFFECTIVE: EffectiveBindings = resolveBindings({});

export function useAllEffectiveBindings(): EffectiveBindings {
  return useContext(BindingsContext)?.effective ?? DEFAULT_EFFECTIVE;
}

/// Returns the *first* effective binding for an action, or `null` if
/// the action is currently unbound. Menus render only the first chord
/// — multi-binding lists belong in the Settings → Keyboard panel.
/// When no provider is mounted (e.g. tests), falls back to defaults
/// so menu hints stay reasonable instead of rendering blank.
///
/// Accepts `undefined` to keep the call unconditional from a component
/// that conditionally has an `actionId` — the hook always runs; the
/// caller drops the result when the id is absent.
export function useEffectiveBindings(id: ActionId | undefined): string | null {
  const ctx = useContext(BindingsContext);
  if (!id) return null;
  const keys = ctx?.effective[id] ?? ACTION_DEFS[id].defaultKeys;
  return keys[0] ?? null;
}

/// Widget commands stay on the control so their handlers can read its draft.
/// Capture, display and comparison use the same binding as the window router.
export function useWidgetShortcut(id: WidgetAction) {
  const ctx = useContext(BindingsContext);
  const keys = ctx?.effective[id] ?? ACTION_DEFS[id].defaultKeys;
  return useMemo(() => {
    const parsed = keys.map(parseBinding);
    return (event: KeyboardEvent) => !event.defaultPrevented && !event.repeat &&
      !isCompositionKey(event) && parsed.some(key => matchEvent(key, event));
  }, [keys]);
}
