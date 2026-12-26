# Native playback video

The default desktop preview uses Pixi. Unpackaged builds can opt into the
`weftcut-host` worker on Windows, macOS and Linux. Which crate owns what, and
why, is in
[`docs/architecture.md`](../../../../docs/architecture.md#native-playback-stack)
and [ADR 0199](../../../../docs/adr/0199-the-playback-engine-is-a-hosted-library.md).

## Choose a desktop preview mode

| `WEFTCUT_NATIVE_VIDEO` | Windows | macOS and Linux |
| --- | --- | --- |
| unset | Pixi | Pixi |
| `1` | Inspect via copy | Inspect via copy |
| `viewer` | Shared textures on a hardware adapter, otherwise copy | IOSurfaces on a capable Mac, otherwise Copy Viewer |
| `copy` | Copy Viewer without D3D11 interop | Copy Viewer |

The host copy source packs NV12 or I420p10 in host memory and passes the planes to the
compositor. The Windows shared source converts while it copies the decoder's
surface into an RGBA8 texture. Both produce the same `Picture`, a
timestamped, premultiplied GPU texture: RGBA8, or the half-float working
picture when the caller opens the renderer with `OutputFormat::Working`.
The Electron Viewer owns the output slot and chooses how to consume it.
It can read back packed pixels or copy into a Windows shared texture or a macOS IOSurface. Inspection can skip both. These choices are private to the host.

Decoded video must have even dimensions. The compositor needs a compatible
wgpu adapter (Metal, Vulkan or DX12). Software Vulkan can be useful for
headless tests but may miss playback deadlines.

Each source can name a decode path in its stage packet. A source without a
named path decodes in software. The host names hardware per source; the engine
does not change that choice. The desktop host uses the app's hardware probe. A
host without that probe names its path itself. Hardware support depends on the
driver, codec and source, independently of the wgpu adapter; decoding one frame
does not show that the codec survives seeking.

At stage, an unknown path or a factory that cannot carry the source is refused
with a reason, before any decoder opens; the Viewer returns to Pixi.

A `SourceFailure` identifies the file, version and failed decoder. Main
retries a hardware failure once with that source in software and remembers
the exclusion for the session. Shared delivery stays in place. With other
credits live, a D3D11VA failure suspends the scene until replacement so
healthy cursors can transfer. A software failure returns the Viewer to Pixi.

## Calling the producer

1. Project a validated root composition with `weftcut_project::describe`, then
   build a plan with `Snapshot::new`. The host resolves trusted media IDs. Use metadata for the actual decode
   source. A host supplying a proxy also supplies the original dimensions
   as `preview_extent` on that in-memory media entry.
2. Submit the snapshot to the [engine](../engine/README.md) in a stage.
   The engine quotes the scene and asks the host for resources before opening
   media. An unaccepted replacement leaves the old scene usable.
3. Supply observations for the new scene. The engine schedules the picture and
   selects sources. Copy or read its borrowed output in the sink callback.
   The copy secures independent storage before publication. Release the
   delivery ticket when the reader finishes.

## Drawing directly

Enable the `wgpu` feature. The native Vulkan, Metal and DX12 backends
support immediate data. Check the adapter and explicitly request
`Features::IMMEDIATES` at device creation. It is disabled by default.
Request `max_immediate_size` of at least `LAYER_BYTES`. The device needs
filterable and blendable `Rgba16Float` and sampled integer plane and still
formats. Keep its matching
queue alive and install device error and loss handlers. Pass the pair, output
format, optional matching pipeline, snapshot, transferred stills, cancellation
predicate and progress callback to `Compositor::new`. Cancellation returns
`Ok(None)`. Keep the snapshot for the lifetime of the compositor.

Bind each decoder input once. Upload tightly packed even-sized NV12 or
little-endian I420p10 planes with a matching opaque YCbCr descriptor. A shared
producer writes working-space opaque RGBA8 into its initialized input.
Record with the same snapshot and a position inside its duration. Use the
clip index to supply the corresponding sample. The compositor keeps the
views, bindings, transition assignments and pass storage. Layer parameters
use immediate data in the command stream. wgpu consumes each command encoder
at submission. The queue orders the draw before the sink's copy. A draw
does not wait for completion. At retirement, take the stills for the next
scene on this device and save the compiled pipeline for its output format.

## Scene and timing

The root and its reachable Groups use BT.709. Supported inputs are SDR, PQ and HLG
YCbCr video, static PNG and JPEG overlays, supplied pictures, animated Color layers and nested
Groups. Disabled tracks and audio do not enter the picture. Empty intervals
clear to transparent. Unsupplied Text or Motif layers, animated images, HDR compositions
and unsupported time maps require fallback. Still images open only after admission and must
match their declared dimensions.

## Supplied pictures

Use `LayerInput::Picture` with a `PictureSource`, the usual transform and
`EdgeMotion::default()` for no entrance or exit. Build a `Snapshot` from
the description alone. Set `sequence` to `None` for a single full-size
raster of at most 64 MiB. An indexed source supplies a `PictureSequence`
with a frame count, grid, exact content start, positive rational rate
and negotiated read divisor. A key promises the same logical dimensions
and pixels for each frame across stages. One key has one read divisor in a
scene. Different placements can have different clocks. The
[engine](../engine/README.md#supplied-pictures) requests rows during playback.

Use the same exact local clock as a video clip in this placement.
Compute `start + max(0, local × rate)` exactly, floor to a whole microsecond,
then select the last canonical timestamp at or before that instant on the
sequence grid, clamping to the first and last frames. The editor preview
can show the previous frame when floating-point parent rates round down
at a boundary, while the engine keeps the sequence synchronized with video
by composing the rational rates and phases exactly.

Supply tightly packed straight-alpha sRGB RGBA8, top row first. The logical
dimensions are 1 through 8192. Set the divisor to one for a full-size host,
or choose a supported reduction before planning. Divide each dimension
rounding up for the packed rows. The transform and anchor still use the
logical dimensions. A GPU pass reads straight texels individually and
premultiplies before any filtering. The source depth selects the resident
format. RGBA8 rows become premultiplied Rgba8Unorm. Deeper inputs use
Rgba16Float. At unit scale,
full opacity, zero rotation and divisor one, an integer **top left**
lands samples on texel centres. Over transparent black the RGBA8 target
quantises the working premultiplied channels. Opaque pixels and alpha
round trip, transparent RGB clears, and translucent RGB approximates
`round(channel * alpha / 255)` within one code value including half-float
rounding. Fractional placement uses the same linear sampler as stills.

Set `snap_at_rest` to false for authored placement. When true, a whole
turn (including zero) with stationary position rounds the transformed
quad origin to the nearest composition pixel. Ties go right on X and up
on Y because Pixi rounds in Y-flipped clip space.
The draw uses that corner as its pivot. Position includes edge
travel and must be equal at the sample and one local microsecond to
either side, limited to the layer span. This gives identical placement on
seek and playback. The editor compares with its last composite instead,
so it can round a seek into a slide and leave the first stopped frame
unsnapped. Scale and opacity changes alone allow snapping.

`AnchorFrame` puts the pivot at `origin + anchor * size` in natural pixels
before scale and rotation. Omit it for the whole image. Each end of a picture
layer can specify a `Fade` with its own span in layer-local microseconds
and signed vertical offset in composition pixels at the transparent end.
Cubic ease-out runs from each edge towards the interior. Nonpositive spans
do nothing. During overlap the opacity factors multiply and offsets add.

`Snapshot::pictures` lists distinct keys in ascending order after
projection through the Group clocks and ancestor trims. `PicturePlan::drawn_frames()`
yields the content index of each sampled run. `PicturePlan::draws(frame)` lists half-open root frame ranges for that content frame. Planning allows
up to `MAX_PICTURE_RUNS` (1,048,576) runs across placements before merging.
Repeated samples of one frame occupy a single run. A nonempty projected interval can have no grid sample.
Its key stays in the list with no draw for that placement. Transition
captures use both participants inside their ordinary draw ranges.

The initial demand covers simultaneous draws. Call
`Snapshot::set_picture_window` to quote preparation and retention too.
The planner expands the ranges by the window, counts overlapping ranges
of a shared frame once and sweeps the changes in bytes, releasing before acquiring
at a tie. `Demand::picture_bytes` adds the largest sampled upload to
the peak sum of resident textures. Both use the packed dimensions. An
RGBA8 frame costs `RGBA8_BYTES` per pixel in each role. A key without
draws costs nothing. Both `scene_bytes` and `texture_bytes` include this
quote. It counts texture payloads, excluding CPU rows, wgpu's internal
staging buffers and driver allocation overhead.

Direct compositor users can query `Snapshot::resident_pictures` at the root
frame index. Filter transferred `Stills` to the receiving window and
matching extents. Call `Compositor::retain_pictures` before adding inputs,
check the rows with `PicturePlan::validate`, then call `upload_picture` for
each missing `PictureId` with its plan. Give both operations a GPU timeout.
The queue orders the conversion before the draw. The compositor waits
for the preceding submission that used pictures before another upload
or an eviction. `take_stills` waits for the same work before handover.
A draw referencing an absent frame fails.

## Still files

The interval from the last old picture to the first new one includes opening,
decoding, uploading and converting new or changed stills. Unchanged stills
pay only a metadata lookup and scene binding. The producer checks cancellation
between files. An individual file operation can delay cancellation.

Static PNG and grayscale or three-component JPEG are the supported containers.
Untagged input is authored as straight sRGB. PNG sRGB, sRGB-compatible
chromaticities and gamma, and full-range RGB cICP with BT.709 primaries and
the sRGB transfer are accepted. Conflicting values, animation, HDR metadata,
ICC and Exif are refused. JPEG application metadata other than APP0 and
APP14 is conservatively refused because it can carry colour declarations
the decoder does not expose. Every JPEG start-of-frame type is checked for
eight-bit precision and one or three components before decoding. PNG sRGB
rendering intent does not change the source encoding. PNG samples
through eight bits expand to RGBA8. Sixteen-bit PNG expands to RGBA16 and
uploads as integers. Normalization by 65535 and the straight-sRGB chain
precede storage in the half-float working format. Each distinct file
reserves a working texture and a full RGBA16 upload. File preparation
can hold decoded rows for every file and submit several conversions.

File refusals carry a `StillFailure` with the scene path and a typed reason.
The engine reports `Refusal::Still` for metadata and read errors
(`StillError::Io`), incomplete or corrupt pixels (`StillError::Decode`),
and unsupported declarations. Placements with the same path and extent
share a texture and a single charge in the scene quote.

## Layer evaluation

Layer-local tracks use the shared evaluator for keyframes, tangents,
extrapolation, XY motion and distance along a path. Every picture layer can
carry an ordered `Layer::effects` list. Each `Effect::params` slice holds
one track per entry in [`EffectKind::parameters`](src/description.rs).
Every track samples the same fractional local time as the transform.
The layer shader samples the transformed picture and applies tint,
opacity, fades and quad coverage.
It runs brightness, contrast, saturation, highlights, blur, sharpen and
chroma key in list order, then cuts the result to the crop before blending
or transition capture. A Group applies its chain when drawing the
completed child canvas.

Chains of single-pixel operations add no passes or image targets. For a
nonempty chain the last two words of the layer immediates select a range
of words in one read-only storage buffer. Records contain a u32 opcode
followed by one f32 per parameter, without padding. A single-parameter
effect takes `EFFECT_BYTES` (8 bytes) and chroma key takes 44 bytes.
The planner sweeps the visible root frame ranges of all placements,
including nested instances, summing the record sizes on each frame.
The upload reserves as many bytes as the buffer.
`Demand::effect_bytes` reports the peak buffer alone. Both costs are
included in `scene_bytes` and `texture_bytes`. The device must support a
fragment storage binding of that size. Empty chains use the plain pipeline.

### Neighbourhood effects

The compositor splits a draw at every blur, sharpen or chroma key.
The first pass captures the transformed layer with its leading colour
adjustments. Each neighbourhood filter reads the previous picture and
applies the next run of colour adjustments on its last pass. The last
pass of the chain applies any crop in the original layer coordinates
and blends directly into the parent or transition capture. The parent
resumes with its earlier draws intact.

The [blur shader](src/filters.wgsl) uses Pixi's five linear taps on
premultiplied RGBA. Strength is a distance in composition pixels.
Four horizontal passes use spacings proportional to 8, 4, 2 and 1,
normalized so the sum of their squares is the squared strength.
Four vertical passes repeat those spacings. The capture and each pass
round to the nearest half-float before the store so a flat colour stays
constant even on drivers that truncate.

Sharpen takes one pass. Four differences on straight RGB at offsets of
one composition pixel add detail to the centre. A transparent neighbour
has no weight. The result clamps before premultiplication with the
original alpha. A nonpositive amount leaves the sample alone.

Chroma key takes one pass. Its colour difference uses the premultiplied
input. The dominant key channel wins ties in green, red, blue order.
Negative shrink takes the minimum of the five clipped mattes, positive
shrink the maximum. Feather averages five such results. Matte view paints
that value as opaque grey throughout the filter area, including transparent
pixels. Normal view subtracts the screen, reduces spill and restores half
the removed luma as neutral grey.

As in Pixi's FilterSystem, fit the transformed bounds to the viewport
before padding each side by the integer part of the sum of twice each
absolute blur strength. This order admits pixels outside the viewport.
Sharpen and chroma key add no padding.
Round outward once on the render grid and skip draws with an empty
rectangle. At reduced resolution divide tap spacing by the composition
pixels per target texel. A one-pixel tap on an evenly halved or quartered
grid reads linearly at half or a quarter of a texel. Unpainted padding is
transparent. A tap beyond the padded rectangle reads the nearest texel
centre on its edge.

`Snapshot::filter_targets` indexes one pair of working textures.
Each axis takes the maximum, across placements sampled on the root grid,
of the scaled composition side plus two outward-rounded margins from
the strength tracks' interpolation bounds. This covers moving layers
without reallocating. Even overlapping draws reuse both textures because
one chain finishes before the next begins. The pair is charged through
the ordinary target quote even when the margin is zero.

Snapshots with a non-Normal `blend_mode` fail compilation, so
the desktop editor continues to render them with Pixi.

Each Group instance has a separate placement path. Rational source phases
and positive affine rates compose through nested placements. Source selection
floors to integer microseconds only at the decoder boundary. The scheduler
follows forward transport observations. Backward seeks remain discontinuities;
clip reverse is a time-map feature and is outside this interface.

A frame plan lists child passes before their parent. Crossfade, Wipe and
Slide capture their two participants, then composite the result at the
first participant in paint order. Disjoint transition windows reuse a pair
of targets. The first transition claiming a layer wins. The host reserves
intermediate surfaces and images before rendering. A scene
with no video requires zero decoder slots.

## Colour

Composition happens in one working space: half-float, premultiplied BT.709 as
it is delivered, gamma included. A picture enters through a chain from
`weftcut-color` chosen by its description (matrix, primaries, transfer, range, bit depth,
alpha) and leaves through one more for an 8-bit output. A source no chain
accepts is refused at planning, and the preview stays with Pixi.

YCbCr converts once per decoded picture, before any scaling, so a layer filters
R'G'B'. Chroma is the nearest sample. The shared animation evaluator produces
authored RGBA bytes for a solid colour, including interpolated keys. Once a
source enters composition, Groups, transitions, opacity and fades retain
working precision. Only RGBA8 delivery quantizes the composite to bytes.

The [editor's colour matrices](../../src/renderer/render/effects/filters/colorMatrices.ts)
act on straight RGB. In premultiplied form only the contrast offset needs
an explicit alpha factor. [Highlights](../../src/renderer/render/effects/filters/highlightsSources.ts)
uses clamped straight RGB and limits gain by the peak channel. Each
intermediate clamps premultiplied channels independently to the unit
interval, so an RGB channel can exceed alpha.

Coverage is the area of the unit pixel inside the transformed crop.
The shader intersects aligned intervals directly. At a rotated boundary it
integrates the height inside the crop along the four directed pixel edges.
This includes corners and layers thinner than a pixel. Collapsed layers
cover nothing. The geometry is exact in real arithmetic, subject to f32
transform and intersection error and the target format's rounding. Pixi covers slanted edges in quarters
in the preview and not at all inside a Group, a transition or an export.

The [project adapter](../project/src/media.rs) reads the exact FFmpeg
pixel format of the selected file. The source retains its coded depth and
chroma sampling. The frame declares the samples the compositor receives.

- Eight-bit sources use NV12. Nine-bit sources expand to ten bits.
  Ten-bit 4:2:0 keeps every code value. Sources above ten bits lose
  precision when packed to ten bits. All three deeper cases use I420p10.
- Packing reduces 4:2:2, 4:4:0 and 4:4:4 chroma to 4:2:0 at the chosen
  depth before the shader samples it. The packed luma keeps its resolution.
- Untagged `yuvj` formats use full range. Explicit range takes precedence.
  BT.2020 SDR uses the same display-referred transfer as other admitted
  video and converts primaries to BT.709. Alpha video, RGB, palette,
  gray, big-endian and unrecognised formats are refused.
- [PQ and HLG](../color/README.md#hdr-sources) are tone-mapped before
  composition at either packed depth, including tagged eight-bit proxies.
  The compositor shares a compiled conversion by plane layout and complete
  colour description, independently of source size and decoder.

On Windows only eight-bit SDR D3D11VA sources use the keyed RGBA8 input.
HDR and deeper sources copy back on the compositor adapter. VideoToolbox,
VAAPI and NVDEC also use copy-back. Input storage is independent of the
Viewer's final output delivery.

## Check decoded pixels on Windows, macOS and Linux

From `apps/desktop`, configure the [decode test environment](../../../../docs/agents/testing.md#hardware-run-before-a-release)
for the host's LGPL libraries.

```sh
cargo test --locked --manifest-path native/Cargo.toml \
  -p weftcut-host -p weftcut-media -p weftcut-engine --lib
```

Set `WEFTCUT_REQUIRE_HW=1` on Windows to require hardware. On Linux,
set `WEFTCUT_TEST_NVDEC=1` or `WEFTCUT_TEST_VAAPI_DEVICE` to the VAAPI
device's DRM render node, or set both. Each requested decoder must match
software for the PTS and packed Main 10 bytes of every frame. The macOS
test uses VideoToolbox.

The reference is the colour chain evaluated in f64 on decoded codes.
Output may differ by one code value because the GPU computes in f32 and
stores half floats. The tests cover full and limited range, BT.2020 SDR, PQ, HLG,
and adjacent ten-bit codes in the working picture.

## Replay a local project

From `apps/desktop`, use the [decode test environment](../../../../docs/agents/testing.md#hardware-run-before-a-release)
with the bundled LGPL libraries. Pass a trusted project with local media,
a new output filename (or `-` to skip readback) and integer microseconds.

```sh
cargo run --locked --release --manifest-path native/Cargo.toml \
  -p weftcut-host --example render_video -- \
  example.wcpr last.rgba 0 16667 33333
```

Add `--decode-path sw|software|d3d11va|nvdec|videotoolbox|vaapi:<device>`
before or after the positional arguments to name the path on every video
source in the project.

Each JSON line reports composition time, render duration in microseconds,
and the layer ID, requested source time and selected PTS for every input.
The last picture can be saved as tightly packed premultiplied RGBA8.
Timing includes decoding, import and composition submission. It
excludes renderer startup, CPU readback, host transfer and display. The
example grants two workers and two cursors. It runs independently of the
desktop resource governor.

To compare producer costs, use the same media, snapshot and timestamp
sequence for both backends in release mode. Pass `-` for the output and
check all source PTS against the integer stream time base. Report warmup
separately. For example, sample a short-GOP 1080p60 H.264 clip with animated
opacity for seven seconds, excluding the first second from the distribution.
Report the median, 95th percentile and missed frame budgets. Measure Viewer
cadence separately with presentation timestamps and check that native
ownership persisted through the entire sample. A fallback measures Pixi.

## Build the worker and inspect the live editor

From a bootstrapped `apps/desktop` checkout, build the worker and opt in
for one unpackaged app launch. On Linux use the following commands.
On macOS set `FFMPEG_DIR` to `$PWD/resources/ffmpeg-lgpl/mac` and use
the command line tools' libclang.

```sh
export FFMPEG_DIR="$PWD/resources/ffmpeg-lgpl/linux"
cargo build --locked --release --manifest-path native/Cargo.toml \
  -p weftcut-host --bin weftcut-video-host
WEFTCUT_NATIVE_VIDEO=1 npm run dev
```

On Windows use PowerShell.

```powershell
$env:FFMPEG_DIR = (Resolve-Path resources/ffmpeg-lgpl/win).Path
$env:LIBCLANG_PATH = 'C:\Program Files\LLVM\bin'
cargo build --locked --release --manifest-path native/Cargo.toml -p weftcut-host --bin weftcut-video-host
$env:WEFTCUT_NATIVE_VIDEO = '1'
npm run dev
```

Inspection follows the page's root clock. The actor supplies unsaved
state and resolved paths. A per-media
override takes precedence over the project proxy preference. A selected,
ready Quick Proxy is probed for its own decode dimensions and color tags.
The original supplies layer geometry.

The private worker reports its plan before opening media. Main charges
the same session, pixel, GPU buffer and working memory budgets as preview.
Compatible revisions can reuse a worker. Workspace changes cancel
outstanding work. Superseded frame reports are discarded.
Capacity refusal or unsupported content leaves Pixi running.

The main console logs `[native-video]` reports with the composition
timestamp, render time and selected source PTS. No pixels cross the pipe.
This inspection mode consumes additional decoder capacity alongside Pixi.
Pixi keeps the visible preview. Disable the environment flag for normal use.

After building the worker, set `WEFTCUT_REQUIRE_VIDEO_HOST=1` and run
`npx vitest run src/main/playback` to require the worker integration tests.

## Play in the Viewer

Build the release worker above. On macOS install the
[IOSurface addon](../iosurface/README.md) alongside it for shared delivery.
With `viewer` main tries a fresh Mach channel per launch. A missing addon,
unavailable channel or hardware refusal selects byte delivery and logs the
reason. Inspection and `copy` always use bytes on macOS. VideoToolbox
continues to supply planes.

In an unpackaged editor choose Auto decoding. Full, half and quarter
playback resolution select the render scale. The engine keeps source
frames at decoded size. Each pass projects composition coordinates onto
its own rounded target. The shader converts fragment centres and pixel
footprints back to composition units for UVs and edge coverage.

Run `WEFTCUT_NATIVE_VIDEO=viewer npm run dev`
from `apps/desktop`, or set `$env:WEFTCUT_NATIVE_VIDEO = 'viewer'` in
PowerShell before `npm run dev`. A Windows viewer with a hardware adapter
delivers shared textures even when every source decodes in software.
D3D11VA supplies a keyed texture for each eligible source. Software and
copy-back decoders supply packed planes to the same compositor. Set the
value to `copy` to force byte delivery and replace D3D11VA with software. With `1` only the clock
and inspection run. With the switch unset or in a packaged app the viewer
is absent. Both cases leave the shipped preview in charge.

### From clock to screen

The editor owns time. The high-priority playback tick observes the audible
clock while playing and the composition grid while paused. A seek or a
play/pause request breaks the epoch. A nested preview reports the departure
from the root. Main coalesces moving samples at 50 ms intervals. The worker
predicts up to two frames ahead and stops predicting after one second
without correction. Its three outputs cover the current frame and the lead.

Preload converts packed RGBA or an imported texture to a premultiplied
ImageBitmap with colour conversion disabled. It acknowledges the bytes or
releases the import when conversion finishes, before handing the bitmap to
the page. The selection queue holds at most four bitmaps including its
current choice. Only selection closes them. For the serving view, revision
and epoch it chooses the newest picture due at the tick. Matching time is
`exact`, earlier is `late`, a previous choice across a break is `hold`,
and no usable picture is `none`.

[Eligibility](../../src/renderer/render/native/ownership.ts) is checked on
ticks and through subscriptions, including when visibility or export stops
presentation. Normally Pixi keeps composing until the first exact or late picture.
The presenter copies that bitmap into a reusable picture-sized canvas
with replacement blending, preserving transparent pixels. It stretches
one sprite across the exact composition box immediately above the
compositor and below editor overlays. Pixi
submits the same stage at low priority in that tick. Its compositor stage
is hidden and suspension releases its decoder pool. The sprite stays
through a seek, play, pause or preparation of a replacement edit.

Pixi resumes on a refused, denied, failed, parked or ended view, or a
drawing error. A first preparation cannot take the screen. An export
retains its own suspension. On resumption Pixi can use the last canvas
as its outgoing scene until the incoming clips are ready. This
keeps a cold decoder from clearing the screen. The next eligible current
picture can take over again. A failed draw skips that picture.

[Desktop policy](../../src/main/playback/desktop/policy.ts) also returns the
screen after five seconds without a current picture across a break, one
second without advancement while playing, or more than 100 ms behind for
over two seconds of playback. A long GOP can already cost nearly three
seconds to seek. An earlier switch repeats that work. Frozen video with
moving sound and persistent perceptible audio lead warrant giving up.
These failures block only that view and revision, including subsequent
seeks. A new revision or view gets another attempt.

### Making room for the first picture

A denial for sessions, coded area, buffer bytes or ledger memory can mean
Pixi holds the capacity the viewer needs. Main offers `makeRoom` in
the denial's `clear` only if `asked ≤ limit − (held − editor)`. The
denial supplies the request, usage and limit. Main subtracts engine
holdings across launches from the live totals for `editor` ledger
memory, sessions, coded area and preview bytes. See the governor's
[decoder credits by source kind](../../src/main/playback/governor/README.md#decoder-credits).
Retired imports can keep some bytes charged. A later slot can still fail.

The offer names the view, revision and first-picture limit. Thread
denials and refusals leave Pixi running. Only the watched editor's
main frame can return `nativeViewer:yielded` with the matching view and
revision.

A paused, eligible Pixi preview can yield on each offer for the same revision.
A denial during play waits for a pause while the denial stands. The page
renders the compositor stage into one RGBA8 texture at the preview's
backing resolution. That costs one extra scene render and four bytes per
backing pixel, with no CPU readback. The sprite sits below the live editor
overlays. Only then does suspension close the decoder sessions. The close
calls precede the yield report on the editor's IPC channel.

A Windows shared preview can wake admission on session or area release,
and later when Chromium drops the last import holding buffer bytes. The
report also wakes a ledger-only denial, including copy-back and software
decoding. Whichever wake starts the retry replaces the denied attempt
and emits `preparing` synchronously. A report that arrives second can
still identify the yield for that revision, but cannot wake the attempt
again. While a resource denial stands, main samples reserved MiB.
It starts after rollback and wakes on a decrease, including a background
job finishing after Pixi has reopened its decoder.

The first-picture deadline runs from the snapshot, including preparation
and any play or seek. A current picture replaces the snapshot in the same
tick. On timeout, another denial, refusal, failure or lost eligibility,
Pixi borrows the snapshot until the new scene is ready.

If the same revision is denied again after a yield, main omits
`makeRoom` across edits of that view. Offers resume on a new view, a
picture from a serving attempt, a decrease in the watched ledger, or a
preview or buffer reservation returned by another user of the budget.
`serving` precedes the first decoder request and can still lead straight
to denial. Engine returns, including rollbacks and loans from retiring
workers, never restore offers. A predecessor's return can still wake admission. A
session and its last imported texture count as one release even when
the texture outlives the retry. Raising a setting alone sends no wake.

### Returning decoder credits

When a view ends with decoder credits outstanding, main stops observations
and holds the page's `clear` until the governor has the last decoder back
or its worker settles. The page keeps the last picture during preparation.
A fresh preparation, detach or replacement cancels the pending message.
Detaching a live project can issue its own clear after retirement.
Navigation and quit stop observations silently because a clear would
reopen Pixi decoders in a departing document during cleanup. With no
project attached there is nothing to clear. With no decoder loans an
attached project's clear is immediate.

The worker's existing 30-second retirement limit and 60-second graph
deadline through `Parked` bound a stalled park. On shutdown the deadline
to `Bye` is 35 seconds. On failure the supervisor escalates termination
after two seconds and settles after confirmed exit and pipe drain. Main
doesn't return credits on a timeout or add another timer.

### Parking for Pixi

The page reports the first local condition on `nativeViewer:availability`
and sends `available` when the last one ends. Export, a hidden or nested
preview, capture, transform, effect or colour overrides, crop or path
editing, a borrowed monitor and an explicit
decode choice all count. Changing between conditions keeps the same park.
A mount checks the inputs even if the ticker never starts.

Main stops the clock, aborts preparation and parks both worker scenes.
The page normally keeps the canvas or yield snapshot until the decoder gate
sends `clear` with reason `parked`. Pixi then borrows it as the outgoing scene.
If Pixi already draws, it continues. An export retains its separate hold.
Capture includes the wait for the gate in its existing first-picture
deadline and reads only after Pixi replaces the outgoing scene.

Main's `stallMs` bounds the page's wait even while paused. The picture is
frozen while the user edits, so the same limit as a playback stall applies.
A yield retains its own deadline, including before the first opening.
If the park wait expires, the page warns once and resumes Pixi as on
`clear`. Main still accounts for outstanding leases, so Pixi may fall
back to software decoding. A late `clear` cannot resume Pixi twice.

While parked, edits replace the saved snapshot without preparing a scene.
The same page can switch projects and stay parked. Returning starts a new
revision of the latest project, even when the picture is unchanged. If
`clear` left first, Pixi draws through preparation. If preparation cancels
the clear, the page keeps its picture through the change of scope. Controls
arrive in send order. The new opening starts above main's epoch high-water
mark, and selection admits only its view, revision and epoch. An old
selection can bridge the gap as a hold. A denial can use the usual yield
path. Resuming alone provides no evidence of capacity for a failed yield.

A first-picture timeout (including a yield deadline), stall or sustained
lag gives back immediately. The report names the view and revision so
a late report cannot park a newer edit. Only that revision stops. The
next edit can stage. A missing selection or drawing error remains transient.

There is no return delay. Repeated short conditions close the engine's
decoders on each entry and Pixi's on each successful handover back.
Before considering a delay, measure condition durations and spacing,
decoder reopen and seek costs by lane, time to the first bound Pixi frame
and first current engine picture, and dropped frames during those switches.

### Other readers and limits

The colour picker borrows Pixi for a frozen composite or a tap on a filter
input. A position capture pins both decoder anchors and composition to the
requested time, waits for the frame to bind, and releases the pin even
on readback failure. The display sample and PNG test hooks read the live
stage, including a held picture. Layer trim and transition edge drags use
`useEditPreview` to borrow the monitor. Pixi serves their temporary time
until the gesture restores the playhead. Ordinary scrubs, project changes,
font and Motif repaints update the live preview without a separate readback.
Foreground export and agent stills suspend the preview and use
the export worker's compositor. Background export and calibration have
independent renderers. Review snapshots, thumbnails, filmstrips and Motif
covers use their own rendering or media services.

On close or replacement, the live page can briefly reopen Pixi decoders
for the outgoing project on `ended` and releases them again as it switches.

On Chromium GPU process loss main retires the shared view. A new view
served within a second in the app trial, but the preview surface itself
stayed lost with either producer. Both draw through that surface. Giving
Pixi ownership cannot recover it.

For the [Electron specs and pixel comparison](../../../../docs/conformance.md#native-engine)
build the E2E app and run `npx playwright test native-viewer --workers=1`
under each viewer value. The pixel spec compares a side-by-side H.264
and MPEG-2 scene with software byte delivery. In viewer mode it compares both
software-only and automatic inputs on the delivery reported by main.
The benchmark can sample `nativeVideoScreen()` for
owner, reason, displayed position and identity, tick and outcome counts,
give-backs by reason and Pixi's unchanged owner composite count. During a
yield the owner is `yielded`. `waitingForClear` marks a held screen awaiting
decoder return. `waits` counts entries into that wait, `clearTimeouts` counts
expiries and `reports` counts availability messages, including revision-only
failures. Read `yields`, `taken`, `yieldGiveBacks`
by reason, `snapshotMs` (page time to create the texture and submit the
render, excluding GPU completion) and `yieldToPictureMs` (through the
successful replacement). Record
delivery, source lanes, post-break wait, progress, lag in time, and decoder occupancy
on each machine before revisiting the lead and deadlines.

The handover spec generates a UHD H.264 clip with FFmpeg and opens a
paused project. Restoring the BT.709 declaration lets the worker
request the clip while Pixi already has it. For D3D11VA, the spec
sets `performance_policy.decoder_limit` to one. For planes, it observes
each producer alone and sets `resource_policy.memory_mib` so the work
allowance fits each solo ledger total but falls below the engine's
editor reservations plus Pixi's decoder. Windows copy still has a
D3D11VA Pixi decoder. The spec skips with the measured constraint if
the claims or memory pressure leave no such target.

To keep the same live Pixi session through denial and an edit without a
yield, the spec sets a zero session limit for shared textures or a GPU
buffer limit below the planes input pool. Once the engine draws
under a larger budget the overlap can yield again. With room for one set
of decoders the spec selects FFmpeg and enters crop editing, compares
flipped interiors against Pixi after parked edits, and checks continued
playback with explicit decoding. It also fills the remaining work budget
during play and releases the claim after a denial. A ledger wake must
stage and serve the same revision. The page can show its picture or
give back to Pixi for a slowdown. The spec restores the settings.

The resolution test in `native-viewer-pixels.spec.ts` changes Full to
half and quarter while paused and returns to Full during play. It checks
submitted dimensions, coloured regions and edge placement across the
composition, one revision per change and uninterrupted worker ownership.
