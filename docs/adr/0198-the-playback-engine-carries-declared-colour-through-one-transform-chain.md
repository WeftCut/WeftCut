---
status: accepted
---

# The playback engine carries declared colour through one transform chain

Date: 2026-12-18. Supersedes
[ADR 0014](0014-export-color-perceptual-conformance.md) for pictures the
playback engine draws. The Pixi renderer keeps 0014 and 0022 until the engine
replaces it.

## Context

ADR 0014 makes the working space the delivery space, with no output transform,
and names its own revisit trigger: HDR or wide gamut becoming a deliverable.
Issue #363 makes them one.

The engine's first version copied the 8-bit form of that decision. Textures are
`Rgba8Unorm`, the shader rounds after every draw, opacity is floored to a byte to
match Pixi's sprite tint, and nothing says what colour a texture holds. Each new
layer kind repeats the assumption. The conversion itself exists four times: CPU
Rust, HLSL, and two shading languages in the renderer.

## Decision

- **Every picture declares its colour.** A descriptor holds primaries, transfer,
  matrix and range (the H.273 values) and the alpha mode. Inputs, the working
  space and outputs all carry one. A value the container does not give is filled
  by one rule before the engine sees it, never by a default inside the engine.
- **Conversion is input → working → output**, each a chain of small operations
  built from two descriptors. The compositor runs a chain without knowing any
  standard by name. A monitoring transform and an export transform are separate
  output chains over the same working picture.
- **One chain, two products.** It emits WGSL and evaluates itself on the CPU in
  f64. The CPU result is the reference; the GPU is held to it within a stated
  tolerance.
- **A pair with no chain is refused inside the engine, not shown to the user.**
  PQ and HLG can be described before they can be converted; until then the project
  stays on the existing renderer. No input is relabelled to make it pass. The end
  state is what editors do: an HDR source in an SDR composition is tone-mapped,
  never rejected.
- **The user can override a source's declared colour**, for files with missing or
  wrong tags. The override replaces the descriptor before the engine sees it. The
  setting itself arrives with HDR support.
- **The working picture is `Rgba16Float`.** Quantization happens once, in the
  output step. Storage precision and colour space are separate choices: one
  constant names the format.
- **The default profile keeps the current look**: display-referred,
  gamma-encoded BT.709, composited premultiplied, video clamped to [0, 1] on
  input. Linear-light compositing changes opacity, transitions and blur in
  existing projects, so it can only arrive as a per-project choice.
- **Pixi is no longer the pixel oracle.** The engine drops Pixi's byte rounding.
  A comparison over the same scenes bounds the distance instead
  ([Conformance § Native engine](../conformance.md#native-engine)).

## Rejected

- **`Rgba32Float` working textures.** Twice the memory (133 MB for one 4K
  picture), and blending and filtering them are optional device features. Shader
  arithmetic is already 32-bit.
- **OpenColorIO now.** It can later supply a chain, including 3D LUTs, behind the
  same interface. Until then it would add a C++ dependency on three systems for
  transforms that are a matrix and a power function.
- **Passing values above 1 through the default profile.** Pixi clamps them, so a
  super-white under a half-transparent layer would change.

## Consequences

- Working textures take twice the memory, and the output step adds one draw and
  one texture. Resource quotes must count both.
- A still picture may change by up to three 8-bit levels when the engine takes
  over from Pixi, most of it inside Groups, where Pixi rounds twice.
- Chroma is still upsampled nearest, as on every current lane. Better
  reconstruction changes the look of all sources and is its own decision.
- User-written shaders (#363 §4) will run in the working space. Its descriptor is
  therefore part of their contract.
