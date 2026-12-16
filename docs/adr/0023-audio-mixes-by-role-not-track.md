---
status: accepted
---

# Audio roles mix across tracks and track controls isolate sound within a composition

Date: 2026-12-16

## Context

Two microphones on different tracks can share the Dialogue role. Editors
need to listen to either microphone in isolation and adjust all dialogue
together. A track can also hold a camera's picture and sound together.
Disabling that track cuts the picture and prevents direct clip editing.

## Decision

- The track header offers audio Mute and Solo for Audio and Group clips.
  They affect only sound. The eye controls the entire track's output.
- Solo selects a set of sibling tracks in one composition. A Group passes
  its own mix through the track holding the Group clip. An inactive track
  or a track with no Audio or Group clips cannot silence its siblings.
- Each Audio layer has one role (Dialogue by default, Music, SFX or
  Voiceover). Role mute, solo and gain apply project-wide. An absent role
  entry means unity, unmuted and unsoloed.
- Both track and role gates must pass. Mute wins at either level. Role gain
  multiplies into the member layer's gain envelope.
- Preview and export share this selection. The export dialog shows active
  solos and offers to clear all track and role solos together.

## Consequences

- Mute and solo are saved controls outside undo history. Role gain is a
  recorded edit. Solo leaves all explicit mutes intact.
- Opening a project honors its saved track flags, including flags written
  by a tool. Builds that ignore these flags can play a different mix.
- Role processing with effect tails would require a summing stage and
  separate handling of tails. The current role gain fold needs neither.
