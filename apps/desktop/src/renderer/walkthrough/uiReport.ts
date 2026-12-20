// The editor's answer to `project://ui` (`main/mcp/editorUi.ts`): which
// commands and panels this app has, under the names and keys the user sees,
// and where each shows now. Built from the same catalogues the menus, the
// Quick Actions strip and Settings → Keyboard read, at the moment main asks.
import type { EditorUiCommand, EditorUiReport } from "../../shared/editorUi";
import { PANEL_KINDS } from "../../shared/panelKinds";
import { MENU_SPEC } from "../menu/menuSpec";
import { PANEL_REGISTRY } from "../workspace/panelRegistry";
import { COMMAND_IDS, commandButton, commandKeys, commandLabelKey, commandPanels, panelElement, type AnchorContext } from "./anchors";
import { walkthroughStatus } from "./walkthroughStore";

/// The title key of the menu that lists each command.
const MENU_OF: ReadonlyMap<string, string> = new Map(
  MENU_SPEC.flatMap((section) => section.entries
    .filter((entry) => entry !== "---")
    .map((entry) => [typeof entry === "string" ? entry : entry.id, section.titleKey] as const)),
);

export function editorUiReport(ctx: Pick<AnchorContext, "t" | "bindings">, view: EditorUiReport["view"], language: string): EditorUiReport {
  const commands = COMMAND_IDS.map((id): EditorUiCommand => {
    const menu = MENU_OF.get(id);
    const panels = commandPanels(id);
    return {
      command: id,
      label: ctx.t(commandLabelKey(id)!),
      keys: commandKeys(id, ctx.bindings),
      button: commandButton(id) !== null,
      menu: menu === undefined ? null : ctx.t(menu),
      ...(panels === null ? {} : { panels: [...panels] }),
    };
  });
  return {
    view,
    language,
    panels: PANEL_KINDS.map((kind) => ({ panel: kind, label: ctx.t(PANEL_REGISTRY[kind].titleKey), visible: panelElement(kind) !== null })),
    commands,
    walkthrough: walkthroughStatus(),
  };
}
