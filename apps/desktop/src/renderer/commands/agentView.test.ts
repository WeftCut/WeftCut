import { expect, it, vi } from "vitest";
import { agentViewAllows, agentViewShortcuts } from "./agentView";

it("keeps playback, view, files and history in the agent view, and no edit of the hidden timeline", () => {
  for (const id of ["togglePlay", "seekEnd", "save", "undo", "toggleAgentMode", "toggleSafeAreaGuides", "cyclePlaybackResolution"] as const) {
    expect(agentViewAllows(id), id).toBe(true);
  }
  for (const id of ["splitAtPlayhead", "deleteStartToPlayhead", "deleteSelected", "groupSelected", "addMarkerAtPlayhead", "nudgeBack", "export"] as const) {
    expect(agentViewAllows(id), id).toBe(false);
  }
  const handlers = { save: vi.fn(), splitAtPlayhead: vi.fn() };
  expect(Object.keys(agentViewShortcuts(handlers, true))).toEqual(["save"]);
  expect(agentViewShortcuts(handlers, false)).toBe(handlers);
});
