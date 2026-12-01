---
status: accepted
---

# Tuning constants have one exported home

Date: 2026-12-01

## Context

Retry counts, caps, durations and thresholds were module-private, so the tests
that check them restated each value as a literal. A retuned constant then
either turned a test red with no defect, or left a test passing against a
stale bound that no longer exercised the limit it named. Some values also had
same-named private twins in sibling modules (the timeline tile width in three
strips, the capacity retry in two decoder paths), and one table had to match
across main and the renderer, which cannot import each other's modules.

## Decision

- `apps/desktop/src/shared/tuning.ts` is the one home of a tuning value that a
  test or a second module needs to read: flat named exports, grouped by area,
  each with the doc comment that says why it has its value. The module
  imports nothing, so main, preload, the renderer and workers can all read it.
- The owning module imports the value from there and keeps no private copy.
  A value written inline at its use sites gets a name there.
- A test compares against the imported value: it advances a fake clock by
  it, fills to it, and probes one below and at the bound.
- The Motif frame path keeps its own table in `shared/motifs/tuning.ts`
  (overridable defaults, deadlines and caps) and `limits.ts` (sizes mirrored
  in the native core); its values stay there.
- A value nothing else reads stays private to its module until something
  does.

## Consequences

- Retuning a value changes one line, and the tests follow it.
- Rust constants are not covered; a test in `native/` reads its crate's
  constant directly.
- A value shared with CSS still has a twin in the stylesheet, named by a
  landmine on the constant.
