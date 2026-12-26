# Playback colour

[ADR 0198](../../../../docs/adr/0198-the-playback-engine-carries-declared-colour-through-one-transform-chain.md)
defines the input, working and delivery descriptions. `ColorChain` evaluates
one sequence of operations in f64 and emits the same sequence as WGSL.
The separate HLSL conversion serves the eight-bit SDR D3D11VA path.

## HDR sources

For PQ and HLG video the input chain applies the **SMPTE ST 2094-50
Annex C reference white tone mapping operator** with zero target headroom.
The choice matches the SDR canvas drawn by Chromium 152 from WebCodecs.
The engine owns this operator even when the browser changes.

[The HDR operations](src/chain/hdr.rs) own the constants. The host passes
a positive reference white and a nonnegative content peak in nits to
`ColorChain::with_hdr`.
`ColorChain::new` uses `Hdr::default()`. Our display policy chooses 203 nits
for reference white, assumes a content peak of 1000 nits without metadata,
and fixes the BT.2100 HLG display at 1000 nits with system gamma 1.2.
Content peak controls the shoulder independently of the HLG display.
The engine reads no static or dynamic light-level metadata.

1. Unpack YCbCr using the declared matrix, range and packed depth. Clamp
   the signal to the transfer's domain. Decode PQ with the ST 2084 EOTF
   (absolute luminance up to 10,000 nits). Decode HLG with the inverse
   OETF and apply one OOTF scale based on BT.2020 scene luminance. Both
   yield linear RGB in units of reference white.
2. For content above reference white, compute headroom in stops. The
   knee at one maps to `1 − 0.5 × min(headroom / log2(1000/203), 1)`,
   or 0.5 at the default peak. Construct the Annex C quadratic Bézier
   with κ = 0.65 and sample eight evenly spaced parameter values. Each
   sample stores input, log2 gain and its derivative with respect to input.
   Evaluate the cubic Hermite segment at the largest linear channel.
   Below the knee the gain is constant. Above the peak the largest channel
   maps to one. One multiplier preserves linear RGB ratios. With no
   headroom the chain omits the gain operation.
3. Convert the declared primaries (normally BT.2020) to BT.709 in linear
   light, clip to the unit interval and encode with piecewise sRGB.
   Gamut clipping can change hue. There is no gamut compression.

SDR sources enter the display-referred working space as their coded
values. The corresponding SDR signal for HDR is the sRGB result Chromium
puts on the canvas. Keeping those values preserves the appearance of the
old WebCodecs preview and export. Re-encoding them with BT.1886 would
change shadows and midtones. The working descriptor stays premultiplied
BT.709 with half-float storage. No highlights above one enter composition.

Chromium copies the signal to eight bits before tone mapping. On neutral
bands we see red and blue up to one input code below green. PQ's slope
can turn that offset into several output codes. The engine keeps the
10-bit signal neutral and uses f32 arithmetic and knots. The
[desktop comparison](../../../../docs/conformance.md#hdr-video-in-an-sdr-composition)
bounds the browser picture by evaluating the operator at the corners of
the input interval around each decoded colour.

All sources currently use the same policy. If the compositor begins
supplying per-source light levels they must also participate in its
pipeline key.
