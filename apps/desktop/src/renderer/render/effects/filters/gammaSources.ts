// Gamma: a power curve on each unpremultiplied display-gamma channel, so black
// and white stay where they are and only the midtones move. Per channel, as
// ASC CDL power and lift/gamma/gain grading define it. gammaReference.ts
// is its CPU twin; both backends share this calibration.
// Keep this module plain JavaScript: the GPU parity gate loads the same sources.

/// |log2| of the exponent at `amount = ±100`: the curve runs from `v^0.5`
/// (mid grey 0.5 → 0.71) to `v^2` (0.5 → 0.25), and `±a` are inverse curves.
export const GAMMA_LOG2_RANGE = 1;

// The `1e-30` floor keeps pow() off zero, where both languages leave the
// result undefined (it is exp2(e·log2(x))); the floor raised to any exponent
// in range is below 1e-15, so black still writes as black.
export const GAMMA_FRAG_GL = `#version 300 es
precision highp float;
in vec2 vTextureCoord;
out vec4 finalColor;
uniform sampler2D uTexture;
uniform float uAmount;

void main() {
    vec4 src = textureLod(uTexture, vTextureCoord, 0.0);
    float amount = clamp(uAmount * 0.01, -1.0, 1.0);
    if (amount == 0.0 || src.a < 0.0001) {
        finalColor = src;
        return;
    }
    vec3 rgb = clamp(src.rgb / src.a, 0.0, 1.0);
    float e = exp2(-amount * ${GAMMA_LOG2_RANGE.toFixed(6)});
    finalColor = vec4(pow(max(rgb, vec3(1e-30)), vec3(e)) * src.a, src.a);
}
`;

export const GAMMA_WGSL = `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>,
  uInputPixel: vec4<f32>,
  uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>,
  uGlobalFrame: vec4<f32>,
  uOutputTexture: vec4<f32>,
};
struct GammaUniforms { uAmount: f32, };
@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;
@group(1) @binding(0) var<uniform> gammaUniforms: GammaUniforms;
struct VSOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  var position = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  position.x = position.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  position.y = position.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  let uv = aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw);
  return VSOutput(vec4<f32>(position, 0.0, 1.0), uv);
}
@fragment
fn mainFragment(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
  let src = textureSampleLevel(uTexture, uSampler, uv, 0.0);
  let amount = clamp(gammaUniforms.uAmount * 0.01, -1.0, 1.0);
  if (amount == 0.0 || src.a < 0.0001) { return src; }
  let rgb = clamp(src.rgb / src.a, vec3<f32>(0.0), vec3<f32>(1.0));
  let e = exp2(-amount * ${GAMMA_LOG2_RANGE.toFixed(6)});
  return vec4<f32>(pow(max(rgb, vec3<f32>(1e-30)), vec3<f32>(e)) * src.a, src.a);
}
`;

export const GAMMA_UNIFORM_DEFAULTS = { uAmount: 0 };
