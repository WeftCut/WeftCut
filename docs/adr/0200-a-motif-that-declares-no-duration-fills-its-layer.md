---
status: accepted
---

# A Motif that declares no duration fills its layer

Date: 2026-12-19

## Context

A Motif manifest picks one of three duration shapes (docs/motif-authoring.md
§ Duration): a cap (`max_duration_prop` / `max_duration_s`), a held
in-animation (`content_duration_s`), or none. The guide said the third
animates over the placed duration. The renderer picked frames over the layer,
but a capture request carried no duration, so main gave the page
`default_duration_s` as `ctx.duration`: anything paced by it ran on that fixed
clock. A 2 s Text FX layer stopped its karaoke at 40 %; a 10 s one finished at
5 s and held. Trims, splits and retimes also wrote a content window and a rate
that windowed such a Motif like a video clip (ADR 0092), so a piece of one
showed part of an animation whose length nobody chose.

## Decision

- **No declared duration means the layer is the content.** The page's
  `ctx.duration` is the layer's length in whole frames, and frames run from
  content frame 0 at the layer's start. A trim, split or retime changes the
  layer, so the animation plays again over the new length; the content window
  and rate they write are ignored for this shape. A split writes nothing new:
  each piece is a shorter layer of a Motif that fills its layer.
- **Declared shapes keep windowing.** A capped or held Motif's content is its
  own length; its layers stay windows into it, and trimming one reuses its
  stored frames.
- **The duration rides the request.** A keyed capture request and a bake plan
  carry `durationS`, the duration the frame's key was made with; main refuses
  a keyed request without it rather than store a frame drawn on the default.
  A capture with no layer (covers, MCP previews) uses `default_duration_s`.
- **Keys mark the shape.** A filling Motif's frame keys carry a `fills-layer`
  part, so frames stored on the default clock never match. Declared Motifs'
  keys are unchanged.

## Consequences

- Existing projects change where a filling Motif's layer is not its default
  length, or was split or retimed: the animation now spans each layer. Among
  built-ins only Text FX has this shape.
- A filling Motif is captured again at every new layer length; an author who
  wants window behaviour declares a duration.
- Rejected: storing a per-layer content length so trims and splits window a
  filling Motif. It adds a project field for a length the author chose not to
  declare.
