/// The commands no key can be assigned to, with their labels. `ACTION_DEFS`
/// holds exactly what Settings → Keyboard offers; what belongs here instead is
/// an occasional command a menu carries, or one that needs the thing it was
/// opened on: adding to a Group or moving to a composition means naming a
/// destination, and entering a Group is a double-click on its clip.
export const KEYLESS_COMMAND_LABELS = {
  openGroup: "actions.open_group",
  addToGroup: "actions.add_to_group",
  moveToComposition: "actions.move_to_composition",
  autoCaptionSelected: "actions.auto_caption_selected",
  detectPausesSelected: "actions.detect_pauses_selected",
  describeSelected: "actions.describe_selected",
  reviewShots: "actions.review_shots",
  openMotifPicker: "actions.motifs",
  openAgentPanel: "actions.open_agent_panel",
  openVoiceoverDialog: "actions.open_voiceover",
  recordScreen: "actions.record_screen",
  checkPortability: "actions.check_portability",
  projectTrust: "actions.project_trust",
  packProject: "actions.pack_project",
  openProject: "actions.open_project",
  resetCrop: "crop.reset",
} as const;

export type KeylessCommandId = keyof typeof KEYLESS_COMMAND_LABELS;
