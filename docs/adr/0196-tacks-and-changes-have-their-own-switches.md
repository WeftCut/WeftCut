---
status: accepted
---

# Tacks and changes have their own switches, and a focus shows through both

Date: 2026-12-12

## Context

One switch, the Review overlay ("Tacks & changes"), hid two unrelated kinds
of material on the editor timeline: the Review lane of tack chips, and every
mark of the unreviewed changes (clip edges, ghosts, cut marks, ruler ranges,
Group badges, marker rings). It also hid the review focus. With it off, a
range or change picked in the Changes tab painted nothing: no outline, no
column, no band. Nothing in the tab said why, and the switch sat in the Quick
Actions strip and the View menu, away from the list that showed the result.
The ruler's ranges were further tied to the Review lane existing, so they
showed only in an opening that had seen a work session or a tack.

Tacks and changes are used differently. Tacks are a running conversation.
Reviewing changes is a task that ends with Approve. Hiding the change marks to
edit in peace should not hide the tacks, and the reverse holds too.

## Decision

- **Two switches.** The Tacks switch (`tacksShown`, command `toggleTacksShown`,
  icon `MessageSquareMore`) holds the Review lane. The Changes switch
  (`changesShown`, `toggleChangesShown`, icon `ChangesShownIcon`, a framed ±)
  holds the changes'
  standing marks. Both sit beside the marker toggle in the Quick Actions strip
  and in the View menu. Like the old one, both are runtime state that is not
  saved and has no binding. The old command is gone with no alias. It had no
  default binding, so the only loss is a binding a user set for it.
- **A focus shows through both.** A change, range or tack picked in a list,
  on the ruler or on a ghost paints its outline, column, before frame and
  A/B Roll reveal whatever the switches say. With the Changes switch off, the
  marks of the changes the focus names (`spotlit`) still paint, as does the
  focused range's band on the ruler. The switches hide standing marks only.
  Something asked for is never swallowed.
- **The ruler's ranges follow the Changes switch alone**, not the Review
  lane's existence.

`reviewStore` cannot read the focus, because `reviewFocus` reads `reviewStore`
when its module loads. So each standing-mark read takes the focus from its
caller (`focused`, `spotlit`), and only the timeline leaves combine the two.

## Consequences

- Turning the change marks off while editing no longer hides the agent's
  tacks, and reviewing never ends in a blank timeline.
- With the Changes switch off, the editor timeline stops holding the Review
  view open. A focus then paints from the view that the Changes tab keeps
  fresh, the tab that holds the focus.
