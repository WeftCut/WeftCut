// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { GAMMA_FRAG_GL, GAMMA_LOG2_RANGE, GAMMA_UNIFORM_DEFAULTS, GAMMA_WGSL } from "./gammaSources";
import { gammaReference } from "./gammaReference";

const grey = (value: number, amount: number) => gammaReference([value, value, value, 1], amount)[0]!;

describe("gamma amount", () => {
  it("zero amount is an exact pass-through, including transparent colour", () => {
    for (const p of [[.8,.7,.6,1], [.15,.1,.05,.25], [.1,.2,.3,0]] as [number,number,number,number][]) {
      expect(gammaReference(p, 0)).toEqual(p);
    }
  });

  it("keeps black and white fixed at every amount", () => {
    for (const amount of [-100, -50, -1, 1, 50, 100]) {
      expect(gammaReference([0,0,0,1], amount)).toEqual([0,0,0,1]);
      expect(gammaReference([1,1,1,1], amount)).toEqual([1,1,1,1]);
    }
  });

  it("lifts mid grey with a positive amount and deepens it with a negative one", () => {
    for (const amount of [10, 50, 100]) {
      expect(grey(.5, amount)).toBeGreaterThan(.5);
      expect(grey(.5, -amount)).toBeLessThan(.5);
      expect(grey(.5, amount)).toBeGreaterThan(grey(.5, amount / 2));
      expect(grey(.5, -amount)).toBeLessThan(grey(.5, -amount / 2));
    }
  });

  it("reaches the exponent GAMMA_LOG2_RANGE names at full scale", () => {
    expect(grey(.5, 100)).toBeCloseTo(Math.pow(.5, Math.pow(2, -GAMMA_LOG2_RANGE)), 12);
    expect(grey(.5, -100)).toBeCloseTo(Math.pow(.5, Math.pow(2, GAMMA_LOG2_RANGE)), 12);
  });

  it("makes +amount and -amount inverse curves", () => {
    for (const amount of [25, 70, 100]) {
      for (const v of [.05, .3, .5, .8]) {
        expect(grey(grey(v, amount), -amount)).toBeCloseTo(v, 12);
      }
    }
  });

  it("never reverses tone order or leaves SDR bounds", () => {
    // Plain comparisons and one expect at the end, not one per sample: the
    // negated comparisons make NaN a failure, as the matchers would.
    const failures: string[] = [];
    for (const amount of [-100, -50, -1, 1, 50, 100]) {
      let last = -1;
      for (let i = 0; i <= 4096; i++) {
        const v = i / 4096;
        const [r, g, b, a] = gammaReference([v,v,v,1], amount) as [number,number,number,number];
        const broken = [
          !(r >= last) && "reverses tone order",
          !Object.is(r, g) && "r !== g",
          !Object.is(g, b) && "g !== b",
          !Object.is(a, 1) && "alpha changed",
          !(r >= 0) && "below 0",
          !(r <= 1) && "above 1",
          amount < 0 && !(r <= v + 1e-12) && "brightened while deepening",
          amount > 0 && !(r >= v - 1e-12) && "darkened while lifting",
        ].filter(Boolean);
        if (broken.length && failures.length < 20) failures.push(`amount ${amount}, v ${v}: ${broken.join(", ")} (out ${r},${g},${b},${a})`);
        last = r;
      }
    }
    expect(failures).toEqual([]);
  });

  it("curves each channel on its own and premultiplied input like straight input", () => {
    const full = gammaReference([.9,.5,.2,1], 40);
    const partial = gammaReference([.45,.25,.1,.5], 40);
    for (const [i, v] of [.9,.5,.2].entries()) expect(full[i]).toBeCloseTo(grey(v, 40), 12);
    for (let i = 0; i < 3; i++) expect(partial[i]).toBeCloseTo(full[i]! * .5, 12);
    expect(partial[3]).toBe(.5);
  });

  it("every effect uniform appears in both shader sources", () => {
    for (const name of Object.keys(GAMMA_UNIFORM_DEFAULTS)) {
      expect(GAMMA_FRAG_GL).toContain(name);
      expect(GAMMA_WGSL).toContain(name);
    }
  });

  it("both shader sources build the exponent from the reference's calibration", () => {
    for (const source of [GAMMA_FRAG_GL, GAMMA_WGSL]) {
      const scale = /exp2\(-amount \* ([0-9.]+)\)/.exec(source)?.[1];
      expect(Number(scale)).toBe(GAMMA_LOG2_RANGE);
      expect(source).toMatch(/uAmount \* 0\.01, -1\.0, 1\.0/);
    }
  });

  it("declares GLSL ES 3 and highp before any declarations", () => {
    const lines = GAMMA_FRAG_GL.split('\n').filter(l => l.trim());
    expect(lines[0]).toBe('#version 300 es');
    expect(lines[1]).toBe('precision highp float;');
    expect(lines.findIndex(l => /^(in|out|uniform)\b/.test(l.trim()))).toBeGreaterThan(1);
  });

  it("uses the same plain-JS shader source in the GPU gate", () => {
    const text = readFileSync(new URL('./gammaSources.ts', import.meta.url), 'utf8').replace(/^export /gm, '');
    const shader = new Function(text + ';return { GAMMA_FRAG_GL, GAMMA_WGSL, GAMMA_UNIFORM_DEFAULTS, GAMMA_LOG2_RANGE }')();
    expect(shader.GAMMA_FRAG_GL).toBe(GAMMA_FRAG_GL);
    expect(shader.GAMMA_WGSL).toBe(GAMMA_WGSL);
    expect(shader.GAMMA_UNIFORM_DEFAULTS).toEqual(GAMMA_UNIFORM_DEFAULTS);
    expect(shader.GAMMA_LOG2_RANGE).toBe(GAMMA_LOG2_RANGE);
    expect(GAMMA_WGSL).toContain('mainVertex');
    expect(GAMMA_WGSL).toContain('mainFragment');
  });
});
