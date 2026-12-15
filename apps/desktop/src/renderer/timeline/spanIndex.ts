interface Span {
  id: string;
  startUs: number;
  endUs: number;
}

export interface PaintWindow {
  startUs: number;
  endUs: number;
  retained: readonly string[];
}

/// Positions in the original paint order, even when track order differs
/// from time order. Each midpoint holds its subtree's latest end, so a
/// spanning clip cannot hide an earlier match or force a scan back to zero.
export function indexSpans(spans: readonly Span[]) {
  const positions = new Map<string, number>();
  const ordered = spans.map((span, position) => {
    positions.set(span.id, position);
    return { startUs: span.startUs, endUs: span.endUs, position, latestEnd: span.endUs };
  }).sort((a, b) => a.startUs - b.startUs);

  function augment(lo: number, hi: number): number {
    if (lo >= hi) return -Infinity;
    const mid = (lo + hi) >>> 1;
    const span = ordered[mid]!;
    span.latestEnd = Math.max(span.endUs, augment(lo, mid), augment(mid + 1, hi));
    return span.latestEnd;
  }
  augment(0, ordered.length);

  return ({ startUs, endUs, retained }: PaintWindow): number[] => {
    const hits: number[] = [];
    function visit(lo: number, hi: number) {
      if (lo >= hi || ordered[lo]!.startUs >= endUs) return;
      const mid = (lo + hi) >>> 1;
      const span = ordered[mid]!;
      if (span.latestEnd <= startUs) return;
      visit(lo, mid);
      if (span.startUs < endUs && span.endUs > startUs) hits.push(span.position);
      visit(mid + 1, hi);
    }
    visit(0, ordered.length);
    if (retained.length) {
      const seen = new Set(hits);
      for (const id of retained) {
        const i = positions.get(id);
        if (i !== undefined && !seen.has(i)) {
          seen.add(i);
          hits.push(i);
        }
      }
    }
    return hits.sort((a, b) => a - b);
  };
}
