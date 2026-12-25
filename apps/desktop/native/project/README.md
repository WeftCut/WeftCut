# Project to playback scene

Pass a schema-8 document, borrowed `Pictures` and a media path
resolver to `describe`. Use `describe_with_explicit_paths` when the host
must choose a decode path for each video. Both return a scene description
or a typed error before any source file opens.

## Layer effects

The adapter keeps enabled effects in list order and reads each parameter
on the transform clock. Missing or empty tracks use the
[parameter catalog](../../src/shared/effects/params.ts) defaults.
[`EffectKind::parameters`](../video/src/description.rs) supplies the names,
order and defaults for all seven kinds, including the ten chroma key tracks.
Slider ranges guide editing. Disabled and unknown effects are skipped.
See [layer evaluation](../video/README.md#layer-evaluation) for pass order
and filter bounds.

## Text decisions

For each enabled Text layer on an enabled track reachable from the root,
put its layer ID in `Pictures.layers` with one of the following values.

- `Some(PictureSource)` names an immutable key, extent and optional anchor
  frame. The [engine](../engine/README.md#supplied-pictures) requests
  the corresponding pixels from its host.
- `None` skips a layer that draws nothing.

Other map entries have no effect. Absent decisions yield
`Error::MissingPictures` with all missing IDs sorted lexicographically.
A shared composition contributes its layers once. Feature refusals during
the walk take priority so the host can avoid rasterising a document that
already needs fallback. The missing list precedes final scene validation
and path resolution.

Unsupported blends, a Typewriter entrance, an unknown preset or
a change between adjacent RGBA key values refuse even an explicit skip.
Static values, single keys and equal key values are constant. The ordinary
transform and opacity readers place the picture. The preview worker sets
`Pictures.snap_at_rest` to request [snapping at rest](../video/README.md#supplied-pictures).
The default preserves authored placement.
Each fade lasts the lesser
of 400 ms and one third of the layer interval. Slide travel uses half
the authored font size in composition pixels. Layout, content and drawing
belong to the host. The [shared samples](tests/textAnimation.json) check
the engine and the editor against the same local times.

## Motif decisions

Bind each visible Motif ID in `Pictures.sequences`. A missing entry or a
source without a sequence refuses with `unsupported layer <id>`. An explicit
`None` omits the layer and any transition that requires it. A root left
without any layers still refuses with `no visible layers`.

The host resolves the grid, duration in frames, content start and rate.
The adapter uses that clock directly. The sprite pivots about the anchor
on the full logical rectangle, even with reduced rows. It uses the ordinary
position, scale, rotation, opacity, effects and composition clocks. It
ignores title frame overrides, snapping, fades, crop and flip fields.
