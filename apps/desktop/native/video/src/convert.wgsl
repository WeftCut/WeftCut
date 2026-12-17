// One picture through one colour chain, pixel for pixel. The chain's own
// source is put in front of this file.

@group(0) @binding(0) var picture: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let uv = vec2f(f32(i & 1u), f32(i >> 1u));
    return vec4f(uv * 2. - 1., 0., 1.);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
    return convert(textureLoad(picture, vec2u(p.xy), 0));
}
