---
status: accepted
---

# Review lists every difference from the baseline, whoever made it

Date: 2026-12-14

## Context

ADR 0115 split the differences from the Review baseline by commit source: an
entity any Agent-sourced commit touched was an unreviewed change, every other
difference was the user's own, counted but not listed. Changed ranges borrowed
that split per entity (ADR 0169), and the Changes list showed a user change
only under a range that also named an agent's (ADR 0195).

The split was kept per entity instance, while a range compares what plays.
The two disagree whenever the user's edit makes a new instance out of an
agent's change. An agent moves a clip and the user razor splits it: the right
half is a new layer no agent commit touched, so the stretch it plays in became
the user's own and left the list, with half of the agent's move. A copy or a
re-added clip behaves the same. The reverse also held: any user edit of an
entity an agent once touched read as the agent's. The diff infers no cause
between entities (ADR 0116), so the split could not be made exact, only moved.

Approve all and Revert all already acted on whole states and took the user's
differences with the agent's. The list showed part of what they act on.

## Decision

- **Review lists every difference from the Review baseline, whoever made
  it.** As with uncommitted work in version control: what differs from the
  last approval is in the next one. A changed range carries no source, the
  Review view has one list, and a tack's `review` record names no author per
  change.
- **The baseline is the state just before the first agent commit since the
  last approval.** History holds `{ base, effects, open }`. While not open,
  nothing is listed and the baseline follows the user's edits. The first
  Agent-sourced recorded commit (a checkpoint restore an agent performs
  included) pins the baseline at its predecessor and opens the review. Once
  open the baseline holds, and every later commit, an agent's or the user's,
  is compared against it.
- **Approve all closes the review**: the baseline is the current state and
  nothing is listed until an agent commits again. **Revert all keeps it
  open**, so undoing the revert lists the same changes again. A work session
  that begins while the open review lists nothing closes it.
- **Who did what is read where it is recorded**: the Activity tab per call
  (what one call's ops did) and History per op actor. A row of the Changes
  list still names the work session that last touched its entity, where one
  did.

## Consequences

- The user's edits made after an agent began are listed, counted in the
  badge, and approved or reverted with the agent's. Edits made before the
  agent's first commit are in the baseline and never listed.
- After Revert all the review stays open: what the user edits next is listed
  until Approve all, or until a work session begins with nothing differing.
- A range the user's edit cuts in two stays listed whole, and a mark on it
  holds by the same rule as any other (ADR 0195).
- The per-entity `agentTouched` set, the user list and count on the Review
  view, the `source` and `includes_user` of a range, and the "You" row badge
  are gone.

Rejected: keeping the split and following instances by content (it needs the
causal chain ADR 0116 declines to infer); a separate section for the user's
changes (the same split, drawn elsewhere); pinning the baseline at the work
session's checkpoint whatever the user edits before the agent's first commit
(those edits would be listed as if they followed the agent's work).
