// Canonical container-PTS ↔ normalized source-time conversion for the
// WebCodecs decode paths. The clock is anchored in the SAME integer-
// microsecond domain that EncodedVideoChunk/VideoFrame use; callers must not
// independently recreate packet PTS from Mediabunny's floating-point seconds.

const US_PER_SECOND = 1_000_000;

export interface DecodeClockPacket {
  /// Mediabunny's integer timestamp used by `toEncodedVideoChunk()`.
  readonly microsecondTimestamp: number;
  toEncodedVideoChunk(): EncodedVideoChunk;
}

export interface PreparedDecodePacket {
  readonly chunk: EncodedVideoChunk;
  /// Presentation timestamp normalized so the first visible packet is 0.
  readonly sourcePtsUs: number;
}

/// The tick rate the clock measures in. A whole number of ticks per second
/// under 1 MHz is coarser than a microsecond, so each truncated microsecond
/// timestamp still names exactly one tick. A finer or fractional rate cannot be
/// recovered from the timestamp: the clock then counts microseconds.
function tickRate(ticksPerSecond: number | undefined): number {
  return ticksPerSecond !== undefined && Number.isInteger(ticksPerSecond) && ticksPerSecond > 0 && ticksPerSecond < US_PER_SECOND
    ? ticksPerSecond
    : US_PER_SECOND;
}

/// The tick whose time, truncated toward zero to whole microseconds, is `us`.
/// Each tick is longer than a microsecond, so exactly one tick truncates to
/// `us`: the first at or after it, or for a negative time the last at or
/// before it.
function ticksAt(us: number, rate: number): number {
  const remainder = us % US_PER_SECOND;
  const seconds = (us - remainder) / US_PER_SECOND;
  const partial = (remainder * rate) / US_PER_SECOND;
  return seconds * rate + (us >= 0 ? Math.ceil(partial) : Math.floor(partial));
}

/// Ticks → microseconds, truncated toward zero (`media_time::ticks_to_us`).
function ticksToUs(ticks: number, rate: number): number {
  const remainder = ticks % rate;
  const seconds = (ticks - remainder) / rate;
  return seconds * US_PER_SECOND + Math.trunc((remainder * US_PER_SECOND) / rate);
}

export class DecodeClock {
  private constructor(
    private readonly originUs: number,
    private readonly rate: number,
  ) {}

  /// `ticksPerSecond` is the track's time resolution (Mediabunny's
  /// `getTimeResolution()`): every packet time is a whole number of its ticks.
  static fromOrigin(originUs: number, ticksPerSecond?: number): DecodeClock {
    return new DecodeClock(originUs, tickRate(ticksPerSecond));
  }

  static fromFirstPacket(
    firstPacket: Pick<DecodeClockPacket, "microsecondTimestamp"> | null,
    fallbackOriginUs: number,
    ticksPerSecond: number,
  ): DecodeClock {
    return DecodeClock.fromOrigin(firstPacket?.microsecondTimestamp ?? fallbackOriginUs, ticksPerSecond);
  }

  /// Container timestamp (µs) → normalized source-content timestamp (µs): the
  /// distance from the origin in ticks, truncated once, as the native lanes do
  /// (`media_time::ticks_to_source_us`; both pass
  /// `fixtures/decode-time-golden.json`). Subtracting the two truncated
  /// microsecond times instead can put a frame 1 µs past its own time, where a
  /// query at that time still picks the frame before it.
  sourceUs(containerUs: number): number {
    return ticksToUs(ticksAt(containerUs, this.rate) - ticksAt(this.originUs, this.rate), this.rate);
  }

  /// Normalized source-content timestamp (µs) → container timestamp (µs). At
  /// or before every packet `sourceUs` places at `sourceUs`: the two
  /// truncations it adds can only move it earlier.
  containerUs(sourceUs: number): number {
    return sourceUs + this.originUs;
  }

  /// Prepare one packet for decode and derive scheduling time from the actual
  /// chunk timestamp, so dispatch and decoder output cannot use different
  /// rounding rules for the same packet.
  prepare(packet: DecodeClockPacket): PreparedDecodePacket {
    const chunk = packet.toEncodedVideoChunk();
    return { chunk, sourcePtsUs: this.sourceUs(chunk.timestamp) };
  }
}
