# Stored Motif frames

`weftcut-motif-frame` reads and writes WCMFRM03 as specified by ADR 0078
and ADR 0154. The caller owns the file and chooses its path. Supply the
declared original size to every read. Both dimensions must be in 1..=8192,
giving at most 256 MiB of tightly packed straight sRGB RGBA8.

- `encode(size, rows)` returns the complete file. Each band is one zstd
  frame with content checksum, starting on a multiple of four rows.
- `read(input, size)` returns full-size rows from any `Read`.
- `read_scaled(input, size, divisor, cancelled)` accepts 1, 2 or 4. The
  reduced dimensions round up. Each box averages alpha over the covered
  pixels and weights colour by alpha. A fully transparent box is black.
  Cancellation is checked before each band and returns `Interrupted`.

The reader checks the original dimensions and band table, bounds compressed
input per band, and verifies the exact decompressed length and end of file.
A reduced read holds the output, one compressed band and one full-size
decoded band in addition to the decoder's own storage.

The desktop addon still has its own implementation until cutover.
[`motif_frame_compat`](../tests/motif_frame_compat.rs) exercises each
writer against the other reader at all three scales.
