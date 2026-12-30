---
status: accepted
---

# Example projects are pinned downloads, opened through a walkthrough

Date: 2026-12-29

## Context

A new user has no project to try the editor or an agent on. The example,
"Threads", comes in two parts: the finished cut, and its footage, music and
Motifs on an empty timeline for an agent to cut. Each is one pack (`.wcpk`,
ADR 0178), too large to ship in the installer. The example has to open
without a second download on every click and without overwriting anything
the user keeps under the same name. Its Motifs come from outside the user's
library, so opening it raises the project trust question (ADR 0182).

## Decision

1. **A pack is a content catalog item.** Each example is a catalog entry of
   kind `example-project` (ADR 0039): a fixed-tag release URL, byte count and
   SHA-256, the same artifact on every platform, raw (`archive: none`), filling
   no engine field. It downloads through the content queue, so it resumes after
   a drop, a cancel or a quit, and is cached under
   `<dataRoot>/downloads/<id>/<version>/`. No model list shows it.
2. **The pinned hash is both the safety check and the dedupe key.** A cached
   pack is reused, never fetched again. Before each unpack its bytes are hashed
   again (about a second for 185 MB); a cached file that no longer matches is
   deleted and downloaded once more, and a second mismatch fails the open.
3. **The copy is trusted only by the user.** A copy goes through the normal
   trust flow (ADR 0182) like any project: the pinned hash proves the bytes
   are the published ones, not that the user has chosen to run them.
   Trusting a project is part of working with WeftCut, and the example is
   where a new user first meets it; the materials walkthrough explains that
   step.
4. **Names are never reused.** A copy goes under the default parent for new
   projects (the last parent chosen, else Documents) as `Threads` or
   `Threads materials`, or the first of `… 2`, `… 3`, … that nothing non-empty
   occupies, whoever made it. Nothing is overwritten or deleted: a new copy of
   the materials leaves the old one where it was.
5. **App settings remember the copy, not the project.** `example_projects`
   in app settings holds per example the folder last unpacked, the pack
   version, and the walkthrough's step and whether it was closed. A record whose
   folder no longer holds `project.wcpr` counts as absent. Opening again
   reopens the recorded copy: the finished film only while it came from the
   current pack version, the materials whatever version made them, since they
   hold the user's work. The project format gains nothing.
6. **The walkthrough is the only part that knows both sides.** Main's example
   service downloads, verifies, unpacks, records and opens, and knows
   nothing of the UI. The materials' walkthrough is built on the walkthrough
   cards (ADR 0201) and finds its project by comparing the open folder with
   the record.

## Consequences

- A quit mid-download resumes with the queue; a quit mid-unpack leaves no half
  folder, since the native unpack stages and then renames; a quit while
  editing leaves a normal project in Recents.
- Removing the download frees the cache and leaves every unpacked copy and
  its record alone.
- A new cut of an example is a new release tag, catalog version and pin. Old
  finished copies stay on disk and the next open unpacks beside them.
- A cached pack and every copy made from it each take disk; the dialog shows
  each pack's size and offers removing the download.
- `app_settings.json` gains an optional field older builds ignore, so no
  format version moves.
