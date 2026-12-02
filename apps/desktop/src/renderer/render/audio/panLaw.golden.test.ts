// Cross-language golden for the pan law. The SAME fixture is asserted by
// native/eval/src/lib.rs::pan_law_golden_matches_fixture against the native
// pan_coeffs; a value passing one side and failing the other is pan-law drift.
import { describe, expect, it } from "vitest";
import fixture from "./panLawGolden.fixture.json";
import { panCoeff } from "../../eval";
import type { Envelope } from "./envelope";
import { buildPanGraph, constantPanGains, type PanGraph } from "./panGraph";

interface Coeff { name: string; pan: number; channels: number; expect: number[] }
interface Apply { name: string; pan: number; channels: number; in: number[]; expect: number[] }

const fx = fixture as { coeff_cases: Coeff[]; apply_cases: Apply[] };

describe("pan law golden (cross-language)", () => {
  for (const c of fx.coeff_cases) {
    it(`coeff: ${c.name}`, () => {
      for (let i = 0; i < 4; i++) {
        expect(panCoeff(c.pan, c.channels, i)).toBeCloseTo(c.expect[i]!, 5);
      }
    });
  }
  for (const a of fx.apply_cases) {
    it(`apply: ${a.name}`, () => {
      // The preview applies the law through the Web Audio matrix buildPanGraph
      // wires; the mixer sets its gains from constantPanGains.
      const ctx = new FakeGraphContext();
      const graph = buildPanGraph(ctx as unknown as BaseAudioContext, a.channels);
      const env: Envelope = { stepUs: 10_000, spanUs: 1_000_000, values: [a.pan] };
      const g = constantPanGains(env, a.channels);
      graph.gains.forEach((node, i) => (node.gain.value = g[i] ?? 0));
      const [l, r] = ctx.render(graph, a.in);
      expect(l).toBeCloseTo(a.expect[0]!, 5);
      expect(r).toBeCloseTo(a.expect[1]!, 5);
    });
  }
});

interface FakeNode {
  kind: "gain" | "splitter" | "merger";
  gain: { value: number };
}
interface Edge { from: FakeNode; to: FakeNode; output: number; input: number }

/// Records the nodes and connect() edges a graph builder makes, then renders one
/// sample through them: a splitter fans its input's channels out by output index,
/// a gain scales the sum of its inputs, a merger's input index is its channel.
class FakeGraphContext {
  private readonly edges: Edge[] = [];
  private node(kind: FakeNode["kind"]): FakeNode {
    const n: FakeNode = { kind, gain: { value: 1 } };
    const connect = (to: FakeNode, output = 0, input = 0) => {
      this.edges.push({ from: n, to, output, input });
      return to;
    };
    return Object.assign(n, { connect });
  }
  createGain() { return this.node("gain"); }
  createChannelSplitter() { return this.node("splitter"); }
  createChannelMerger() { return this.node("merger"); }

  render(graph: PanGraph, source: number[]): [number, number] {
    const input = graph.input as unknown as FakeNode;
    const out = (n: FakeNode, output: number): number => {
      if (n === input) return n.kind === "splitter" ? source[output]! : source[0]! * n.gain.value;
      if (n.kind !== "gain") throw new Error(`unexpected ${n.kind} feeding a node`);
      const sum = this.edges.filter((e) => e.to === n).reduce((s, e) => s + out(e.from, e.output), 0);
      return sum * n.gain.value;
    };
    const merger = graph.output as unknown as FakeNode;
    const channel = (ch: number) => this.edges
      .filter((e) => e.to === merger && e.input === ch)
      .reduce((s, e) => s + out(e.from, e.output), 0);
    return [channel(0), channel(1)];
  }
}
