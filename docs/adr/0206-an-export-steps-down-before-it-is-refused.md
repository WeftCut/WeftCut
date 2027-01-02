---
status: accepted
---

# An export steps down before it is refused

Date: 2027-01-01

## Context

Export admission reserved the whole working set against the working allowance
(ADR 0101, ADR 0104) and refused at once when the smallest plan did not fit.
Two things made that refusal wrong in both directions.

The encoder's share of the plan was one formula for every encoder
(`128 MiB + 32 bytes per pixel`), claimed before the encoder was chosen. The
ffmpeg process that encodes holds far more when it is a software encoder with
look-ahead, and less when it is a hardware one
([measurements](../notes/export-encoder-memory-2027-01.md)): libx264 at its
default speed holds about 1.9 GiB for 4K, libx265 10-bit about 3.5 GiB,
h264_nvenc about 0.8 GiB, VideoToolbox about 0.2 GiB. The formula gave 381 MiB
for all of them, so a software 4K export was admitted on a machine that could
not hold it.

The working allowance is 40 % of the Memory target, itself about a third of
RAM. A project that edits fine on an 8 GiB machine could be refused an export
the machine can hold once preview stops, and the only way out was a setting
the user had to find.

## Decision

- **The plan charges the encoder that will run.** The renderer asks the
  encoder registry which encoder the export gets (`export_video_encoder`)
  before it sizes the plans; the answer carries what that encoder's process
  holds at the export's size, bit depth and speed
  (`encoder_memory_mib`, `native/src/export/encoder_registry.rs`). The sink
  resolves the encoder first and claims the same figure. A choice asked ahead
  is the one the encode gets, also when the probe's answer is not cached.
- **Admission tries four steps in order, and refuses only after the last**
  (`main/exportAdmission.ts`):
  1. the plans as asked, within the working allowance;
  2. the plans as asked, **alone**;
  3. the plans with a **low-memory encoder**, within the working allowance;
  4. those plans, alone.
- **Alone** sizes the export against what the host can spare now instead of
  the working allowance: available memory, read fresh after preview released
  its decoders, less a reserve of one eighth of RAM (at least 1 GiB, at most
  4 GiB). The lease overfills the ledger on purpose, so nothing else starts
  beside it: no fresh claim is admitted until it ends, and preview stays
  suspended even with **Preview during export** on. App
  pressure does not refuse it; critical host memory does. When running
  background work (a proxy, a waveform) holds the memory that would make the
  difference, the export waits for it as a busy budget does, instead of
  stepping further down. It takes its smallest plan (the fewest frames in
  flight), though the host could spare a fuller one: past the allowance the
  export holds as little as it can, and a lower Memory target never makes an
  export hold more. The output is the one the user asked for.
- **An export does not wait for the editor when it can run alone.** Within
  the working allowance a busy budget is waited out: another export, a
  derivative, a model ends. Leases a window holds for the editor may not: a
  suspended preview keeps the Motif pictures it shows. When those alone keep
  the plan out (it would not fit with every other holder gone), the export is
  asked alone before it waits. If the host cannot take it alone it waits as
  before, since an editor lease may still end (a capture, a probe): it is not
  refused and does not change encoder for it.
- **A low-memory encoder** is the same codec's software encoder run without
  the frames it holds for look-ahead: libx264 and libx265 with
  `-tune zerolatency`, AV1 on libaom with `-lag-in-frames 0`. The file is
  valid and keeps its codec, size, bit depth and rate control, and compresses
  less well at the same bitrate. Hardware encoders and the intra codecs
  (ProRes, DNxHR) have no such form. AV1 takes libaom here whatever the
  ordinary choice is: SVT-AV1 cannot drop its look-ahead with a target
  bitrate.
- **Alone comes before the low-memory encoder**: a step that leaves the file
  as asked is taken before one that changes it.
- **The job says which steps it took.** `memory_steps` on the export job
  lists `alone` and `low_memory_encoder`; the panel and `get_export_status`
  show them, so a file that compresses less well is never a silent outcome
  (ADR 0156).
- **A refusal names the limit that refused.** Within the working allowance it
  is still `ResourceBudget` pointing at the Memory target. When the export
  did not fit the host alone, the fault carries `host`, and its options are a
  smaller frame or closing other applications: raising the Memory target
  would not help.
- **A hardware encoder that fails mid-export still stops the export** with
  the retry button (ADR 0192 §4). Stepping down happens before the first
  frame, where nothing has been written.

## Consequences

- An export alone may hold more than the Memory target, including one the
  user set by hand. The target bounds what the app holds while the user works
  in it; an export alone has stopped that work, and the reserve is what
  protects the host.
- A software export that was admitted before on the old formula may now run
  alone or with the low-memory encoder, and says so.
- The figures in `encoder_memory_mib` are measured peaks of the encoder
  process at four threads plus a tenth. They are estimates per encoder kind,
  not guarantees: the sampler and critical-pressure refusal stay the guard.
- ADR 0101's "a static minimum above the working allowance refuses at once"
  and ADR 0104's note on `budget-too-small` now describe only the last step.
