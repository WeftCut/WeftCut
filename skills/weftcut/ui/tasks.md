# How a person does it in WeftCut

What a user does by hand for each common task, so a walkthrough or a "how do I…" answer names the right controls.
A camelCase word in backticks is a command id, anchored as `{ "command": "splitAtPlayhead" }`; a panel is written as its anchor, e.g. `{ "panel": "timeline" }`. Both are anchor values for `show_walkthrough`.
Keys are not listed: users rebind them, and the card draws the user's own binding. Modifier gestures (Shift+click, Alt+drag) are listed because no setting changes them.
When this file and the app disagree, `read_project { view: "ui" }` is the live truth: labels, bindings, which menu lists a command, which buttons and panels are on screen.

Words: the UI calls a layer a **clip**; say clip to the user. A **Group** is a timeline placed as one clip. A **link** makes clips travel together (a video and its sound). Keys that edit clips (split, delete, copy, paste, select all, group, link, nudge) work only while the Timeline panel has focus: have the user click the timeline first.

## Bring media in and place it
1. `importMedia` (File menu, "Import media…") adds files to the Media Pool `{ "panel": "media" }`. Dropping files from the desktop onto the pool also imports (gesture, no command: anchor to the pool).
2. Drag a card from the pool onto a track in the timeline (gesture, no command: anchor to the pool, then the timeline or a `{ "track_id": … }`). A card can be dragged only once the pool has it ready.
3. Tracks are made by placing content; there is no "add track" step. Dropping on the thin strip above the top track makes a new track at the top.
4. Every project has an A roll and a B roll track. The default A/B Roll display shows only role tracks; `toggleDisplayMode` (Quick Actions strip) switches to All Tracks.
5. A video with sound is placed as a video clip plus a linked audio clip.

## Play, scrub, step, move between edits
- `togglePlay`. The Preview panel `{ "panel": "preview" }` also has Play / pause, Jump to start, Jump to end, and a timecode: click it, type a time, press Enter to seek.
- Scrub: press and drag on the timeline ruler (gesture, no command: anchor to `{ "panel": "timeline" }`).
- Step: `seekFrameBack`, `seekFrameForward`, `seekSecondBack`, `seekSecondForward`, `seekStart`, `seekEnd`. Inside a Group, start and end are the Group's ends.
- `seekPrevEdit` / `seekNextEdit` park the playhead on a cut, showing the incoming clip's first frame. `seekPrevMarker` / `seekNextMarker` walk the markers.
- `toggleFollowPlayhead` (Quick Actions strip) sets whether the timeline pages to keep it on screen.
- Zoom: `zoomTimelineIn`, `zoomTimelineOut`, `zoomTimelineFit`, or Ctrl+wheel, Alt+wheel or a pinch over the lanes (gesture, no command: anchor to `{ "panel": "timeline" }`). By default the wheel scrolls time and Shift+wheel scrolls tracks.

## Select, move and trim a clip
- `selectTool` (Quick Actions tools row) must be armed. Click a clip to select it and its link; Shift+click toggles; Alt+click selects one member of a link. Dragging from blank lane space draws a selection box. `selectAll` / `deselectAll` are in the search palette, not the Edit menu.
- Move: drag the clip body (gesture, no command: anchor to the `{ "layer_id": … }`). Dragging up or down changes track; dropping on the strip above the top track makes a new one. `moveToNewTrack` (Edit menu, clip right-click) does that without a pointer and keeps the clip's time.
- Duplicate: Alt+drag the body (gesture, no command: anchor to the clip). Or `copySelected`, then `pasteAtPlayhead` (both on the clip right-click menu).
- Trim: drag the clip's left or right edge (gesture, no command: anchor to the clip). A clip narrower than 18 px on screen shows no trim edges: zoom in first. Alt+drag on an edge trims that link member alone.
- Snapping: moves, trims, drops and blade cuts snap to other clips' edges and the playhead while the magnet `toggleTailSnap` (Quick Actions strip) is on. Holding Mod (Ctrl; Cmd on macOS) during the drag bypasses it for that drag; the frame grid still applies. Escape abandons a drag.
- A locked clip, or one on a locked track, can be selected but not moved or trimmed. Exact Start and Duration are in the Attribute panel `{ "panel": "attribute" }`.

## Split at the playhead; the Blade
- `splitAtPlayhead` (Quick Actions edit section, Edit menu, clip right-click). If selected clips cross the playhead, only they are cut; otherwise every clip under the playhead. Linked audio is cut with its video. Over a gap nothing happens. A cut adds no fade.
- The Blade: arm `toggleBladeMode` (Quick Actions tools row, Edit menu), then click a clip where it should be cut (gesture, no command: anchor to the clip). The cut snaps like a drag; hold Mod to cut on the plain frame grid. `selectTool` or Escape returns to Selection.

## Delete, ripple delete, delete start or end
- `deleteSelected` (Edit menu, clip right-click) lifts the selection and leaves a gap. With keyframes or a transition selected it deletes those first.
- `rippleDeleteSelected`, "Ripple delete" (Quick Actions edit section, Edit menu, clip right-click under Delete): removes the clips and moves everything after them left, on every track. When it is greyed, its tooltip names the clip or link in the way.
- Close a gap: click the empty space between two clips on a track to select it (gesture, no command: anchor to the `{ "track_id": … }`), then `deleteSelected` or `rippleDeleteSelected`. Right-clicking a gap offers only Ripple delete.
- `deleteStartToPlayhead` / `deleteEndFromPlayhead` (Edit menu): put the playhead inside the clip first. They remove the part before or after it and close the hole, in one undo step; removing the start moves the playhead with the cut. Same targets as Split; nothing happens on a clip edge or over a gap.
- To remove one member of a link, Alt+click it first.

## Mark a range (in / out)
1. Move the playhead to the start, `markIn`; move it to the end, `markOut`. `clearRange` removes both. All three are in the Quick Actions range section and on the ruler right-click menu, and act at the playhead, not where the user clicked.
2. The range feeds Export (its Range field starts on "In/out range" when one is marked) and New tack (`addTack` covers it).
3. There is one range, on the main timeline's clock. It is not saved, and switching timeline tabs drops it.

## Add text, a colour clip, a Motif
- Text: `addTextLayer` (Insert menu, "Text") adds a Text clip at the playhead in the focused timeline. Or arm `selectTextTool` (Quick Actions tools row, Edit menu) and click empty frame in the Preview to create one there (gesture, no command: anchor to `{ "panel": "preview" }`). The Text tool needs at least one clip in the project.
- Edit the words: on a selected Text clip, double-click its box in the Preview, or click it with the Text tool (gesture, no command: anchor to the clip). Enter adds a line; Ctrl/Cmd+Enter, Escape or a click outside saves. Font and colour are in the Attribute panel.
- Colour: `addColorLayer` (Insert menu, "Color clip") adds a full-frame colour clip at the playhead; set its colour in the Attribute panel.
- Motif: `openMotifPicker` (Insert menu, "Motifs…"). Pick one, set its Props and Timing (Insert at, Track), then press "Add to timeline". A library Motif is copied into the project when added. Select the placed clip to change its props in the Attribute panel.

## Add a transition between two clips
1. The two clips must be visual and touch on one track (a cut).
2. In the Transitions panel `{ "panel": "transitions" }` (open by default, tabbed with the Media Pool) click a card: Crossfade, or Wipe / Slide in a direction. It lands on the cut nearest the playhead; a cut touching a selected clip wins. Cards are greyed with "No cut between two adjacent visual clips".
3. Or right-click the cut on the track and pick from the "Add transition" submenu (gesture, no command: anchor to the outgoing clip; the right-click must land on the cut). `applyDefaultTransition` adds a crossfade at the same cut the panel would use; it has no button or menu row and no default key, so the user runs it from the search palette.
4. The incoming clip moves left by the transition's length. Linked audio at the cut gets an audio crossfade.
5. Click the transition chip to select it: its length is in the Attribute panel, its left edge drags to resize, and `deleteSelected` removes it.

## Captions
- Transcribe: select clips with sound, then `autoCaptionSelected`, "Transcribe selected clip" (clip right-click, Edit menu). The language is detected. Quiet clips bring up a dialog first. The cues land on caption tracks as one undo step and the Caption panel opens. With no model or API key it opens Settings → Transcription.
- From a file: import an .srt, .vtt or .ass and drag its pool card onto the timeline (gesture, no command: anchor to `{ "panel": "media" }`).
- Edit: Caption panel `{ "panel": "caption" }` (closed by default; View menu). Each cue has a timecode button (selects the cue and seeks to it) and a text field that saves when the user leaves it. Size, Outline and Color in the toolbar restyle every caption in one undo step. "Text correction" takes a pasted reference text.
- Each caption is an ordinary Text clip on a caption track.

## Remove pauses
1. Select a clip whose sound plays: an audio clip, or a video with a linked audio clip.
2. `detectPausesSelected`, "Detect pauses in selected clip…" (clip right-click, Edit menu) opens the Pauses section of the Attribute panel and detects.
3. Adjust Preset, Threshold (or "Use suggested"), Minimum pause and Keep per side. Amber bands on the audio clip show each pause.
4. "Audition result" plays the joins. "Mark pauses" adds region markers; "Remove pauses" cuts the pauses and closes the gaps, as one undo step. The agent tool for the same edit is `remove_pauses`.

## Keyframes: animate a property
1. Select the clip and put the playhead over it (the stopwatch says so when it is not).
2. In the Attribute panel, or on an effect parameter in the Effect panel, click the property's stopwatch: it adds a key at the playhead.
3. Move the playhead and change the value, in the field or by dragging in the Preview: an animated property takes a new key there. A property without a stopwatch on just changes value.
4. The chevron in a track header, "Expand keyframe lanes", shows the keys as diamonds. Each lane has Previous keyframe / Add or remove a keyframe at the playhead / Next keyframe. Drag a diamond to move it in time (gesture, no command: anchor to the clip); right-click a key for easing (Linear, Hold, the eases, Smooth, Easing library…). `deleteSelected`, `copySelected`, `pasteAtPlayhead`, `nudgeBack` and `nudgeForward` act on selected keys.
5. Clicking the stopwatch again removes every key and keeps the value at the playhead.

## Effects
1. Select a clip and open the Effect panel `{ "panel": "effect" }`. "Add effect", then search or pick (Blur, Keying, Color, Stylize, Audio).
2. Effects apply top to bottom. Drag a card to reorder, or use its "More actions" menu: Move up, Move down, Reset parameters, Remove. Each card has an on/off toggle.
3. Parameters animate with the stopwatch, as in the keyframe steps. Denoise needs a noise-only region dragged on the clip (gesture, no command: anchor to the clip).

## Audio: mixer, mute and solo, linked audio
- Track header: M mutes a track, S solos it (Ctrl/Cmd-click S solos only that track), the eye hides its output, the lock blocks edits. Undo does not flip these. Mute and solo carry into the export; the Export dialog warns and offers "Clear all solos".
- Role Mixer `{ "panel": "role-mixer" }` (closed by default; View menu): per role (Dialogue, Music, SFX, Voiceover) a gain fader, mute, solo and reset, plus the Master meter. Role gain is undoable.
- Link / unlink: `toggleLinkSelected` (Quick Actions edit section, clip right-click). Two or more unlinked clips link; a selection inside one link unlinks it.
- To edit one member of a link: Alt+click it, or turn on `toggleLinkOverride` (Quick Actions strip) so every edit acts on single clips until it is turned off.
- Right-click an audio clip for "Separate audio to new track". With audio selected and no keys selected, `nudgeBack` / `nudgeForward` slip its sound by one sample against the picture.

## Groups
1. Select clips, then `groupSelected` (Quick Actions edit section, Edit menu, clip right-click). They become one Group clip.
2. Enter: double-click the Group clip (gesture, no command: anchor to its `{ "layer_id": … }`) or `openGroup` (Edit menu, Group clip right-click). It opens as its own timeline tab beside the one it was entered from.
3. Leave: click the parent timeline's tab. The Preview follows the focused timeline by default.
4. `ungroupSelected` puts one plain Group clip's contents back; when greyed, its tooltip names the blocker.
5. `addToGroup` (right-click over the Group clip, "Add to “Name”") moves selected clips in. `moveToComposition`, "Move to timeline" (Edit menu) moves them back out; the clip right-click "Move to…" lists every destination.
6. Each Group is also a card in the Media Pool; dragging it places another instance of the same Group.

## Markers, and tacks for an agent
- `addMarkerAtPlayhead` (Quick Actions markers section, ruler right-click) marks the playhead frame. With a clip selected and the playhead inside it, the marker follows that clip; otherwise it stays at its time. Doing it again on a marked frame opens rename.
- Right-click a marker: Rename, Delete marker, Attach to clip, Detach. Drag it along the marker lane to move it (gesture, no command: anchor to `{ "panel": "timeline" }`). `toggleMarkersVisible` shows or hides the lane.
- The Markers panel `{ "panel": "marker" }` (closed by default; View menu) lists every marker with editable label, colour and note.
- A tack tells the agent what should change. `addTack`, "New tack…" (ruler right-click, or "New tack" in the Agent panel's Tacks tab) opens a card over the marked range, else at the playhead frame. The user types what should change and presses "Add tack".
- `dragNewTack`: after it, a click on the timeline tacks one frame and a drag tacks a range; Escape cancels.
- Tacks show on the review lane below the markers (`toggleTacksShown`). The agent reads them when the user asks, e.g. "check my tacks". They last for this opening of the project only.

## Undo, checkpoints, history
- `{ "command": "undo" }` and `{ "command": "redo" }` (Edit menu) walk one history shared by the user and agents. While an agent's work session holds the history lock, the user's undo is refused until the session ends or the user presses "Unlock undo" in the Agent panel.
- `createCheckpoint`, "Create Checkpoint…" (Edit menu) names the current state.
- History panel `{ "panel": "history" }` (closed by default): click a row to jump to that state. Its Checkpoints section has New, Restore and Delete. Checkpoints last for this session only.
- Not undoable: track eye, lock, mute and solo, and canvas settings.

## Export
1. Optionally mark a range first.
2. `{ "command": "export" }` (File menu, "Export…") opens Export settings.
3. Pick a Preset (Match project, 720p, 1080p, 4K, or My presets), check General, Video and Audio, Range (Whole project, In/out range, Custom), Location and File name, then press Export.
4. Export always renders the main timeline, even from inside a Group. While it runs most panels are locked; Preview and Timeline stay viewable. The agent tool is `start_export`.

## Record screen, camera or microphone
1. `{ "command": "record" }` (File menu, "Record…") opens the prompt.
2. Pick a display, window or camera under Video. Turn on Microphone and, for a display or window, System audio. Video off records the microphone alone, as an MP3. Name is optional.
3. Start. The status bar's work pill holds Pause and Stop; the same command reads "Stop Recording" while one runs, and `stopRecording` works from other apps. Windows and macOS also show a floating bar.
4. The file is imported into the Media Pool; no clip is added, so drag it onto the timeline. Size, frame rate and quality are in Settings → Recording. Closing the project discards a recording not yet stopped.

## Panels and layout; Agent Mode
- The View menu's Panels list opens any panel by name, or brings an open one to the front. To close one, right-click its tab for "Close Panel"; drag a tab to dock it elsewhere. View also has Reset Workspace and saved Workspaces. `toggleMaximizePanel` maximizes or restores the active panel; `focusNextPanel` / `focusPreviousPanel` move focus between panels.
- Closed by default: Caption, Markers, Role Mixer, Agent, History, Shots. `openAgentPanel` opens the Agent panel `{ "panel": "agent" }`, with Activity, Tacks and Changes tabs.
- Agent Mode is a lighter layout: preview, compact review timeline and the Agent panel. Enter with `toggleAgentMode` (View menu, "Enter Agent Mode"); leave with its "Exit to editor" button. Only playback, view, file and history keys work there, so have the user exit to the editor before a walkthrough that edits clips.
- `openSearchPalette` searches commands, media, clips, markers and captions, and runs any command: the fallback when a command has no button.

## Settings
- `openSettings` (File menu, "Settings…").
- Keyboard: every action with its scope and binding. Search, Find by key, Presets (Premiere Pro, DaVinci Resolve, Final Cut Pro), Restore all defaults.
- Agent: connecting an agent to WeftCut's MCP server ("Copy setup prompt", "Copy config") and the path of WeftCut's Skill copy.
- Also there: Transcription, Video understanding, Voiceover and Recording, and the per-project Project page (canvas size and frame rate).
