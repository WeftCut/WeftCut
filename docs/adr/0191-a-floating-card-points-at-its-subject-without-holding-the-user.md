---
status: accepted
---

# A floating card points at its subject without holding the user

Date: 2026-12-08

## Context

The new-tack prompt was a modal dialog in the middle of the window. A tack
points an agent at a range of the timeline, but while the user wrote it the
range was out of sight and the editor was dimmed and locked: they could not
play the range again, scroll to the content they meant, or pick the range
again without throwing away what they had written. Every dialog in the app is
modal (`AppDialog`, ADR 0018), and nothing else could sit beside a place on
screen and leave the editor working.

Base UI's popover was the first candidate, as ADR 0018 would have it. Its
Escape listener sits on the document whatever holds the focus and stops the
event, so an open card would eat the Escape meant for the timeline (leaving
blade mode, releasing the review focus). It also closes on a press outside
and on focus leaving. A card that stays open while the user works elsewhere
would have to override each of those.

## Decision

- **`AppFloat` is the second overlay kind beside `AppDialog`**: a card over the
  editor that holds neither the pointer nor the focus. It has no backdrop and
  no focus trap, and a press outside leaves it open. Escape and ✕ close it, and
  Escape counts only while the focus is inside the card. A key that ends an IME
  composition stays with the input method. When it closes with the focus inside,
  the focus goes back to where it was before the card opened.
- **It points at an anchor and follows it.** The anchor is an element that draws
  the card's subject, such as the draft range on the timeline. Floating UI's
  `@floating-ui/react-dom`, the engine under Base UI's popups, places the card
  beside it. It flips and shifts the card to keep it, side to side, inside
  a boundary the consumer names (the timeline panel), and top to bottom inside
  the window, since a timeline panel is often shorter than the card. It moves
  the card when the anchor moves.
  With no anchor on screen, the card waits centred above the status bar.
- **Dragging detaches it.** A press on bare surface that travels past the
  marquee's 3 px threshold drags the card; controls inside keep their presses.
  A dragged card stays where it was dropped and is kept inside the window. A
  magnet in its header ("Back to its place") pulls it back onto its anchor, and
  so does the consumer picking a new place; a pin was tried first and read as
  "keep it here", the opposite. The arrow keys move a focused card.
  Positions are not saved.
- **Handling the card gives it the focus.** A drag that starts while the focus
  is elsewhere, and the re-attach button that leaves with the detachment, hand
  the focus to the card, so Escape reaches the card the user just moved. A drag
  taken mid-sentence leaves the caret where it was.
- **Stacking**: `--layer-float` is below every dialog, so a dialog that holds
  the user covers the cards it interrupts.
- **The new-tack prompt is its first consumer.** The draft (place and words)
  lives in `tackCompose`. The timeline keeps the drawn range on screen as the
  card's anchor until the draft is sent or dropped. One draft exists at a
  time: `N` with a draft open starts a new one when its range is drawn, and the
  old one goes, words and all; Escape before then keeps the old one. (`N` first
  moved the draft and kept its words, when that was the only way to change its
  range.) Its two ends are moved one at a time: typed as timecodes in the card, or dragged by the lines at the range's
  ends, from the ruler down; the ruler stays the playhead's. A grip over a clip
  edge takes that edge's trim while the draft is open; a grip in the ruler
  only was tried first and left too little to grab. Moving an end is not a new pick: a detached
  card stays where it was dropped, and a timecode typed in one field leaves
  the keyboard in the next. Pressing a grip gives the timeline the focus, as
  any press there does; letting go hands the keyboard back to the words, as a
  pick does, so writing goes on. Escape or ✕ drops the draft; Escape during a
  grip's drag puts the range back instead, as do N and the window losing the
  focus. The modal prompt is removed.

## Consequences

- Dialogs that must hold the user (confirmations, settings, export) stay on
  `AppDialog`. A new prompt about a place on screen uses `AppFloat`.
- Floating UI is a direct dependency at the version Base UI already brings in.
- The timeline's marks follow scroll through a scroll-driven animation, whose
  scroll container is not the anchor's ancestor, so autoUpdate's own scroll
  tracking misses them. Its layout-shift observer sees them only while the
  anchor is on screen: an anchor that scrolls fully out of view silences it for
  good. So the card also re-places itself one frame after any scroll in the
  document, and whenever its anchor's style changes. It does not poll every
  frame, which would read layout on every frame of playback.
- Only one draft exists at a time. Showing a tack's conversation in a card is a
  separate step.

Rejected: Base UI's popover with its dismissal turned off piece by piece (see
Context); a hand-written positioner (flip, shift and anchor tracking are what
Floating UI already does for every popup here); saving where a card was
dragged (a card follows its subject, which moves).
