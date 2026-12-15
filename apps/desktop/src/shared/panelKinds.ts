export const PANEL_KINDS = [
  "media",
  "transitions",
  "preview",
  "timeline",
  "quick-actions",
  "attribute",
  "caption",
  "marker",
  "role-mixer",
  "effect",
  "playhead",
  "agent",
  "history",
  "shots",
] as const;

export type PanelKind = (typeof PANEL_KINDS)[number];
