---
status: accepted
---

# Music is cut on bar lines found by DSP

Date: 2026-12-24

## Context

An agent asked to fit a piece of music to a picture has to cut the recording
where the cut cannot be heard: on a bar line, into a bar that follows the one
before the cut the way the original did. `analyze_audio` gives onset candidates
and energy changes over 60 s windows of the waveform cache. It does not give a
tempo, beats, bars or any measure of whether two bars can be joined, so an agent
either cuts on onsets and hopes, or hands the work back to the user.

The app already decodes every audio-bearing import once into a 48 kHz f32 PCM
conform (`jobs::conform`). A whole track can be streamed from it without
another decode.

A prototype on two solo piano recordings found correct bar lines from a
band-limited log-energy onset envelope, Ellis's dynamic-programming beat
tracker at a tempo supplied by hand, the downbeat phase where the pitch-class
profile changes most, and joins ranked by how much bar X sounds like bar Y−1
(local maintainer notes).

## Decision

1. **A read-only MCP tool, `analyze_rhythm`.** It takes a media item, an
   optional source range (whole item by default, 4 s to 20 min per call), an
   optional `beats_per_bar`, `tempo_hint_bpm` and `max_joins`. It answers tempo
   and its metrical levels, beats, bars, per-bar loudness and ranked joins in
   source µs, with a typed `rhythm` (`steady`, `drifting`, `free`, `silent`), an
   overall `confidence` and notes. Twenty minutes covers a 3–10 minute track or
   a long movement in one call; the conform is streamed, so memory does not grow
   with the range, and a 10 minute track takes a few seconds on one core.
2. **DSP only, no model, no new crate.** The pipeline lives in
   `audio::rhythm`; the FFT is a 60-line radix-2 real FFT, since the analysis
   needs magnitudes at two fixed sizes. `rustfft`/`realfft` (MIT/Apache-2.0)
   are the upgrade if profiling ever asks for it.
3. **Onset envelope: log-filtered spectral flux** (Böck, Krebs and Schedl
   2012; madmom's `SpectralFlux` on a logarithmic filterbank): 2048-point Hann
   frames at 48 kHz every 10 ms (100 frames/s, madmom's rate), triangular
   semitone bands from 30 Hz to 16 kHz merged where they share a bin,
   `log10(1 + 1000·m)`, and the half-wave rectified difference with the frame
   20 ms back (about half a window). A 1 s moving mean is removed and the
   envelope scaled to unit deviation, the normalization librosa's tracker
   assumes. Per-band flux finds a note whose energy does not raise the total,
   where a broadband energy rise misses it (Dixon 2006, Böck 2012).
4. **Tempo: an autocorrelation tempogram with a log-normal prior.** Hann
   windows of 8 s every 1 s (librosa's `ac_size = 8`), each zero-mean and
   divided by the window's own autocorrelation so a steady pulse scores alike
   at every lag, averaged. The beat level is the peak maximizing salience times
   librosa's prior (log-normal around 120 BPM, one octave wide), between 30 and
   400 BPM; `tempo_hint_bpm` narrows the prior to a quarter octave around the
   hint, which selects the nearest metrical level. The salience at the beat
   period is the pulse clarity (Lartillot et al. 2008). Levels at 4, 3, 2, ½
   and ⅓ pulses per beat are reported with their salience, so figuration at
   twice or four times the beat is visible.
5. **Beats: Ellis's dynamic programming (2007) in librosa's form.** Local score
   is the envelope smoothed by a Gaussian of a 32nd of the period; each beat
   links to the best predecessor between half and twice the expected period
   back with cost `tightness · ln(interval / period)²`; tightness is librosa's
   100; the chain ends at the last strong peak of the cumulative score and weak
   end beats are trimmed. The expected period follows the per-window tempogram
   peak within 0.8–1.25 of the global period (median of five windows), which
   lets the grid follow a ritardando without switching level (librosa's
   tracker accepts a per-frame tempo the same way).
6. **Confidence is measured, not assumed.** A second tracker runs on a feature
   that shares no band weighting, the rise of the 120 Hz–6 kHz band
   log-energy (the prototype's feature), and `beat_agreement` is the mir_eval
   beat F-measure (±70 ms) between the two: Zapata, Davies and Gómez's
   committee agreement with two members. Beat confidence is pulse clarity
   (mapped 0.1→0, 0.4→1) times agreement. Under 0.3 the music is `free`: beats
   are returned as guesses and no bars or joins are given, because bars on such
   a grid would be a confident wrong answer. Under 60 % of 8 s windows keeping
   the global tempo within 8 % it is `drifting`.
7. **Bars: downbeat evidence per beat, groupings scored by contrast.** Each
   beat scores harmonic change across it (1 − cosine of summed beat-synchronous
   pitch-class profiles before and after, at half a bar and at about 0.6 s each
   side, Foote's novelty at two widths), plus half-weight onset strength on the
   beat and half-weight bass onset strength, all as z-scores with floored
   deviations. Pitch classes come from a 4× decimated signal: a 2048-point
   window at 12 kHz (5.9 Hz bins), 100 Hz–2.1 kHz, log-compressed magnitudes,
   frames that reach into a neighbouring beat left out. Groupings of 2, 3, 4,
   6, 8, 12 and 16 beats (bars of 0.75–8 s, at least four) are scored by how
   far their best phase rises above the other beats; a grouping gives way to a
   divisor when the lines the divisor adds score at least half as high as its
   bar line (a half bar that repeats the first half stays inside the bar).
   Bar lines are then placed by a second dynamic program over the beats: `g`
   beats apart, or `g ± 1` at a fixed cost, maximizing the summed scores, so an
   inserted or dropped beat costs one irregular bar instead of shifting every
   later line. `downbeat_confidence` is tanh of the margin between the best and
   second-best phase.
8. **Joins: X sounds like Y−1 and X+1 like Y.** Each bar's fingerprint is its
   beats' pitch-class profiles in order; similarity is the mean of
   cos(X, Y−1) and cos(X+1, Y), a join scores similarity minus level jump / 40
   dB, jumps of fewer than two bars either way are left out, and one join is
   kept per ±1-bar neighbourhood. Requiring the bar after X to match Y as well
   as X to match Y−1 checks the join from both sides: what is left behind and
   what is arrived at.

## Considered options

- **Neural beat and downbeat tracking.** madmom's RNN + DBN (Böck, Krebs and
  Widmer 2016) and Beat This! (Foscarin, Schlüter and Widmer, ISMIR 2024: a
  transformer on spectrograms, no DBN) lead the benchmarks, above all on
  downbeats, where DSP methods are weakest. madmom's weights are CC BY-NC-SA,
  which an MIT app cannot ship. Beat This!'s code and weights are MIT (its
  training data is not all freely licensed) and a Rust port exists, but it
  brings an ONNX runtime and a model download for one tool. The DSP pipeline is
  enough where it matters here: one recording, a person who will listen to
  every join, a typed `rhythm` and per-bar confidence that say when to ask. If
  downbeats on pop and dance music prove the weak point, Beat This! is the
  first replacement to evaluate behind the same tool contract.
- **aubio (GPL-3.0), Essentia (AGPL-3.0), BTrack (GPL-3.0).** Licences rule
  out linking. Their methods informed this one: Essentia's multi-feature
  tracker for the agreement confidence; BTrack's comb-filtered tempo with a
  prior and cumulative score is a real-time variant of the same DP.
- **Rust crates.** `stratum-dsp` (MIT/Apache-2.0, a year old, DJ-oriented:
  BPM, key, grid), `beat-track-rs` (an Ellis tracker, a few hundred
  downloads), `librosa-rs` (one release) and `aubio-rs` (GPL bindings). None
  has downbeats from harmony or bar similarity, and the young ones carry more
  risk than the code here.
- **Band log-energy rise as the onset envelope** (the prototype). Simpler, but
  misses notes masked by sustained energy; kept as the agreement feature.
- **Predominant local pulse** (Grosche and Müller 2011, librosa `plp`).
  Follows tempo changes better than a DP with one period, but gives a pulse
  curve, not a beat sequence, and no octave decision. The windowed local period
  in decision 5 takes the part that matters for rubato.
- **A larger tightness.** Ellis tunes it on his own envelope scaling; at 200
  and 400 the piano recording's grid did not change, so librosa's 100 stays.
- **Choosing the grouping by contrast alone, or by a fixed ratio between a
  grouping and its divisor.** On a prelude whose half bar repeats its first
  half, contrast alone picked the half bar and a 1.5× ratio sat on the edge; the
  inner-line rule separates it from two-bar phrases with margin.

## Evaluation

Evaluation follows mir_eval: beats match within ±70 ms (F-measure), and a tempo
counts within 4 %, an octave error only when the level is reported. The unit
tests are synthetic and assert those properties: a click track with accented
downbeats (tempo, beats, bar lines), a chord progression with one planted
repeat (the top join is the planted pair), silence and white noise (`silent`,
and `free` with no bars).

On a solo piano recording with continuous sixteenth-note figuration and a
bar list marked independently (local maintainer notes), the tracker followed
the eighth-note level and the bars of eight eighths; the first 22 bar lines
fell within 40 ms of the marking. Around a held climax the beat grid slipped by
a subdivision, and the bar lines after it sit a quarter bar from the marking,
on stronger harmonic changes than the marking's; which is right needs a
listen. Three electronic and orchestral tracks gave steady tempi, with
groupings of one or two bars that need a listen to tell apart.

## Consequences

- An agent can shorten or lengthen a piece on bar lines by itself and knows
  when to ask; every join still needs a listen, which the description says.
- Known failures: rubato and fermatas (the grid follows slow drift only),
  tempo changes inside the range (analyse sections separately), music whose
  bar line carries no harmonic change or accent (the downbeat is a guess, and
  `downbeat_confidence` says so), two-bar phrases reported as bars and half
  bars reported as bars when harmony moves every half bar (`meter.candidates`
  keeps both; `beats_per_bar` overrides), and compound metres, where the beat
  may be tracked at the eighth.
- The conform must exist; before it does the tool refuses with
  `DerivativeNotReady` and `derivative: "conform"`.
- The catalog grows by about 1.3 KB; the byte budget was raised for it.
