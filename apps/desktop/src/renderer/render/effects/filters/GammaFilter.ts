import { defaultFilterVert, Filter, GlProgram, GpuProgram, UniformGroup } from "pixi.js";
import { GAMMA_FRAG_GL, GAMMA_WGSL, GAMMA_UNIFORM_DEFAULTS } from "./gammaSources";
import { pinUniformBuffer, releaseUniformBuffer } from "./uniformBufferResidency";

export class GammaFilter extends Filter {
  private readonly gammaUniforms: UniformGroup;

  constructor() {
    const gammaUniforms = new UniformGroup({
      uAmount: { value: GAMMA_UNIFORM_DEFAULTS.uAmount, type: "f32" },
    });
    super({
      gpuProgram: GpuProgram.from({
        vertex: { source: GAMMA_WGSL, entryPoint: "mainVertex" },
        fragment: { source: GAMMA_WGSL, entryPoint: "mainFragment" },
      }),
      glProgram: GlProgram.from({ vertex: defaultFilterVert, fragment: GAMMA_FRAG_GL, name: "gamma-filter" }),
      resources: { gammaUniforms },
    });
    this.gammaUniforms = gammaUniforms;
  }

  override apply(...args: Parameters<Filter["apply"]>): void {
    super.apply(...args);
    pinUniformBuffer(this.gammaUniforms);
  }

  override destroy(destroyPrograms = false): void {
    releaseUniformBuffer(this.gammaUniforms);
    super.destroy(destroyPrograms);
  }

  applyAmount(amount: number): void {
    const u = this.gammaUniforms.uniforms as { uAmount: number };
    u.uAmount = amount;
  }
}
