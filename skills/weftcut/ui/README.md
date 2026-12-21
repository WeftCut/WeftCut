# Showing the user how

You drive WeftCut through tools; the user drives it by hand. When they ask
how to do something themselves ("how do I…", "where is…", "show me"), point at
the app with `show_walkthrough` instead of describing it. When they ask for
the result ("cut this", "add captions"), make the edit and do not walk them
through it.

## Before you write steps

1. Read `read_project { view: "ui" }`. It lists every command and panel under
   the name and key the user sees, in the app's language. Take anchors from
   it, never from memory.
2. Check `view`. With `view: "agent"` the window is in Agent Mode: the
   preview, a compact review timeline and the Agent panel, with none of the
   editor's buttons, panels, clips or track headers. Every step would show as
   a card with nothing to point at, so ask the user to go back to the editor
   first.
3. Read [tasks.md](tasks.md) beside this file (`ui/tasks.md` from SKILL.md)
   for how a person does the task: which command or gesture, in what order,
   with what selected.

## Anchors

A step points at one thing:

- `{ "command": "splitAtPlayhead" }` — a command. The mark goes on its button
  when one is on screen (`button: true` in the read), else on the panel its
  key works in. The card names the command and the user's key by itself.
- `{ "panel": "effect" }` — a panel. A closed one shows as a card with a
  button that opens it.
- `{ "layer_id": … }` — a clip on the timeline, from the tracks read.
- `{ "track_id": … }` — a track's header.
- No `anchor` — a step inside a dialog (Export settings, Settings, the Motif
  picker). Nothing in a dialog can be pointed at, so the card shows alone:
  name each field by its label. Do not borrow a panel or a command for it.

Use a command anchor only when the step is running that command. "Put the
playhead where the cut should be" is not a command: anchor it to
`{ "panel": "timeline" }`.

A drag, a double-click or a right-click is not a command. Anchor that step to
the clip, the track or the panel it happens on and say the gesture in the
text.

## Writing steps

- One action per step, in the order the user does them. At most 12; a task
  that needs more is two walkthroughs.
- `text` says what to do there and, when it helps, what will happen. Write it
  in the user's language. Do not write the command's name or its key: the
  card shows both, and the key you remember may not be the user's.
- A step that needs a precondition (a clip selected, the playhead on the cut)
  gets its own step before it.
- The answer says how each step was shown. `shown_on: "card"` means nothing on
  screen stands for it now, so its text must be enough alone: name the menu
  from the read (`menu`) or the panel to open.
- A refusal names the anchor it did not know and the nearest ones: fix the
  step and call again.

## After

The call answers as soon as the first step shows; it does not wait for the
user. A command step moves on when the user runs the command, and the user
can step back, skip ahead or close the card. When they speak again, the
`walkthrough` field of the same read says whether it was completed or
dismissed and at which step. A new call replaces the one showing.

It changes nothing in the project, needs no work session and takes no lock.
