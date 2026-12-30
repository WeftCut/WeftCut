---
status: accepted
---

# Dialogs the app opens by itself wait in one queue, and one modal is on top

Date: 2026-12-29

## Context

Four dialogs open without the user asking: the previous-session report after
an unclean exit, What's New after an upgrade, the Motif trust prompt as a
project opens (ADR 0182), and the export panel when an agent starts an export.
Each was coordinated, if at all, by a flag between a pair of them: What's New
published that it was showing and the trust prompt waited for it, and What's
New hid while the trust dialog was open. The previous-session report and the
export panel waited for nothing, so at launch two or three of them could open
together, and the trust prompt could open under the project-open overlay.

Stacking had the same pairwise shape. `AppDialog` took its depth from React
nesting, so dialogs mounted side by side (the launch dialogs, the export panel,
the trust host) all took the same layer and DOM order decided which one won.
Each drew its own backdrop, so two open dialogs dimmed the window twice, and
Base UI's Escape listener sits on the document, so Escape closed every dialog
mounted beside the top one too.

## Decision

- **The app's own dialogs wait in one queue** (`prompts/promptQueue.ts`). One
  shows at a time. The order is fixed in one table: the previous-session
  report, What's New, the trust prompt, the export panel. Prompts of one kind
  go in arrival order. The prompt on screen is never interrupted: a prompt
  that arrives later waits even if it comes earlier in the order.
- **The queue holds while anything covers the window or holds the user**: any
  open modal, the splash, and the project-open overlay. A modal is
  any dialog on the modal stack, so a dialog the user opened holds it, and so
  does the closing prompt's own dialog. The next prompt shows only once the
  last one's dialog has unmounted, in the same frame, so the dimmer stays put
  between the two.
- **What the user opens shows at once.** File › Trust this project… and the
  property panel's trust button, Help › What's New and Help › Report an
  Issue…, and the export the user starts are not queued. Opening the trust
  dialog by hand drops an open-time ask still waiting, since the user is
  answering it now.
- **A prompt gives its turn back when it closes, when it no longer needs to
  show, or when its owner unmounts**, such as the trust prompt of a project
  closed before its turn came. A turn is never left with nobody to close it.
- **A walkthrough is not a prompt and never waits for one.** It draws over
  every dialog, since its steps may be about the dialog showing (the
  materials walkthrough's first step is the trust prompt). A press on its
  card is not one on the dialog's backdrop, so it leaves the dialog open.
  This holds for the app's walkthroughs and an agent's alike.
- **One modal is on top: the last one opened** (`components/modalStack.ts`).
  Every `AppDialog`, and the search palette, registers while mounted; its
  layer is the `--layer-dialog` pair above the modal opened before it,
  wherever it is mounted. Only the top one draws a backdrop, which covers
  the modals under it, so there is never a double dimmer. Only the top one
  answers Escape. Base UI keeps the focus trap, the aria-hiding and the rule
  that a press closes a modal only on its own backdrop. Whether app actions
  are suspended reads the same stack instead of querying the DOM.
- **Layers are tokens.** Floating cards stay under every dialog, the
  walkthrough over them (ADR 0191, ADR 0201). The project-open overlay and the
  splash, which cover the whole window, take `--layer-project-open` and
  `--layer-splash` at their old values.

## Consequences

- The pairwise flags are gone: What's New no longer publishes that it is
  showing, and it no longer hides behind the trust dialog. A new dialog the
  app opens by itself takes a place in the order table and asks for a turn;
  it does not wait on another dialog by name.
- An agent's export panel can wait behind the launch dialogs or a dialog the
  user is in. The export runs meanwhile; the panel shows its state when its
  turn comes.
- A prompt that reads something before it knows whether to ask holds the
  queue until the read lands (the trust prompt reads the project's state
  first), so a prompt ranked after it never takes the turn while it may still
  come. A read that fails releases the hold without asking.
- The native `window.confirm` the export runner raises is outside the queue
  and the stack.
