---
status: accepted
---

# A main push reuses the pull-request run that tested its tree

Date: 2026-12-04

## Context

electron-ci runs the whole suite (13 e2e legs on three OSes, `checks`, three
`rust-test` legs) on every pull request and again on every push to main. A
pull-request run tests `refs/pull/N/merge`: the pull request merged into main
as main stood when the run started. When main has not moved by the time the
pull request is squash-merged, the squashed commit has the same tree as the
merge the run tested, so the push run repeats that test on identical content.

Of the 20 merges before this decision, 13 merged onto the main their last green
run had tested. Checking the trees confirmed it for two of them, and confirmed
that a merge after main had moved had a different tree. None of the four red
main runs in that window found a defect: three were a macOS `rust-test` that
never got a runner while two main runs held the macOS slots, and one was a
flaky e2e spec.

## Decision

- A pull-request run whose `checks`, `rust-test`, `e2e` and `compare` jobs all
  pass uploads a marker artifact named `ci-tested-tree-<tree sha>`. This is the
  `tested-tree` job.
- On a push to main that is not a release, `release-plan` runs
  `scripts/ci-reuse.mjs`. It takes the tree of the pushed commit and the pull
  request that GitHub records as merged into exactly that commit. A marker
  counts only when its run is electron-ci, on `pull_request`, and tested that
  pull request's final head. Any run can upload an artifact of any name. A run
  on that head executed the workflow in that head, though, so a workflow edited
  to forge a marker would itself land on main and be reviewed.
- When a marker counts, `checks`, `rust-test`, `e2e`, `compare` and `summary`
  skip, and `release-plan`'s step summary links the run that did the testing.
- Anything else runs the full suite: a direct push, a merge after main moved,
  an expired marker, a release push, or a lookup that fails.
- A reused push runs `main-cache` on each OS instead. Caches saved by a
  pull-request run are visible only to that pull request, so main's cache scope
  is the only one every pull request can read. The rust-artifacts key changes
  with every Rust edit. Without a save on main, every pull-request leg after a
  reused Rust merge would rebuild the addons cold.

## Consequences

- About two thirds of merges no longer start a full run on main. They no
  longer compete with pull-request runs for the five macOS slots.
- A main commit made by a reused push was tested only as its pull request's
  merge ref. The nightly run, which runs on main, still exercises main with
  the extra `@matrix` tier.
- `checks` and `rust-test` now wait for `release-plan`, as `e2e` already did.
  A failing `release-plan` therefore skips them as well.
- `npm run e2e:timings` refuses a reused push run, because no e2e leg ran.
- A merge after main moved still runs in full. A merge queue would cover those
  cases too, but it needs required status checks on main, which the
  repository does not use.
