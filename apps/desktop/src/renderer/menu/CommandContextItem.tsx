import { useTranslation } from "react-i18next";

import { getCommand } from "../commands/registry";
import { MenuItem } from "./Menu";

/// One registry-driven row for a CONTEXT menu, the counterpart of
/// `CommandMenu.tsx`'s `CommandMenuItem` for the menu bar. Same payoff: label,
/// handler, enabled/checked state and the accelerator hint all come from the
/// one catalog the palette and the strip read, so a right-click row can never
/// drift from the key that does the same thing.
///
/// Two differences from the menu-bar item, both deliberate:
///
/// - Context menus also accept dynamic ids. The command-list tests check
///   those ids against the mounted providers.
/// - It renders `MenuItem` from `Menu.tsx` rather than a bare
///   `MenuPrimitive.Item`, which is what buys the check glyph, the
///   right-aligned accelerator and the disabled styling. `MenuItem` is only a
///   styled `MenuPrimitive.Item`, so it composes inside a context-menu popup
///   exactly as it does inside a dropdown.
export function CommandContextItem({
  id,
  label,
  hint,
  onRun,
}: {
  id: string;
  /// Overrides the command's own label, so a row can name the thing it was
  /// opened over — `Add to “Lower third”` rather than `Add to Group`.
  ///
  /// The override lives at the CALL SITE and not on `CommandDef` because only a
  /// context menu can honour it: it mounts fresh on every right-click, over a
  /// known target. The Edit menu and the native menu are built once, and the
  /// search palette's index is snapshotted on registry change rather than on
  /// selection change — a target-naming label in any of them would go stale
  /// while still on screen. They keep the plain label deliberately.
  label?: string;
  /// Tooltip (`MenuItem` renders it as `title`). The way a greyed row names
  /// WHICH condition failed, matching how the Quick Actions strip explains its
  /// own disabled buttons.
  hint?: string;
  /// Fires before the command, for the menu to close itself. Base UI closes on
  /// activation anyway, but the menus here own their own open state.
  onRun?: () => void;
}) {
  const { t } = useTranslation();
  const command = getCommand(id);
  // Not registered — a provider that hasn't mounted, or an id that no longer
  // exists. Omit the row rather than render a dead label, the same policy the
  // menu bar and the Quick Actions strip apply.
  if (!command) return null;
  return (
    <MenuItem
      label={label ?? t(command.labelKey)}
      {...(hint ? { hint } : {})}
      // Evaluated here, in the row's own render: Base UI mounts the popup on
      // open, so every open re-reads the predicates.
      disabled={command.enabled ? !command.enabled() : false}
      {...(command.checked ? { checked: command.checked() } : {})}
      {...(command.actionId ? { actionId: command.actionId } : {})}
      onSelect={() => {
        onRun?.();
        return command.run();
      }}
    />
  );
}
