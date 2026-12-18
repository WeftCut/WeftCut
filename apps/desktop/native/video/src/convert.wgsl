// One picture through one colour chain, pixel for pixel. `convert`, the chain,
// and `load`, which reads the source, are put in front of this file.

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let uv = vec2f(f32(i & 1u), f32(i >> 1u));
    return vec4f(uv * 2. - 1., 0., 1.);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
    return convert(load(vec2u(p.xy)));
}
