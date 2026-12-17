import type { ActionId } from "../shortcuts/defs";
import type { HandlerMap } from "../shortcuts/useShortcuts";
import { EXPORT_REVIEW_COMMANDS } from "./exportReview";

/// The keys that still work in the agent view: what an export leaves running
/// (transport, view, navigation), plus the project's files, its history and how
/// the picture plays. The view shows neither the timeline nor its tools, so a
/// key that edits there would change clips the user cannot see. A new action is
/// off by default.
const AGENT_VIEW_ACTIONS: ReadonlySet<string> = new Set([
  ...EXPORT_REVIEW_COMMANDS,
  ...([
    "save", "saveAs", "closeProject", "undo", "redo", "importMedia",
    "setPlaybackResolutionFull", "setPlaybackResolutionHalf", "setPlaybackResolutionQuarter",
    "cyclePlaybackResolution",
  ] satisfies ActionId[]),
]);

export function agentViewShortcuts(handlers: HandlerMap, agentView: boolean): HandlerMap {
  if (!agentView) return handlers;
  return Object.fromEntries(Object.entries(handlers).filter(([id]) => AGENT_VIEW_ACTIONS.has(id)));
}

export function agentViewAllows(id: ActionId): boolean {
  return AGENT_VIEW_ACTIONS.has(id);
}
