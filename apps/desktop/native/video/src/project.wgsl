struct Layer {
    canvas: vec2f,
    anchor: vec2f,
    position: vec2f,
    extent: vec2f,
    rotation: vec2f,
    alpha: f32,
}
@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;
@group(0) @binding(2) var<uniform> layer: Layer;

struct Vertex {
    @builtin(position) p: vec4f,
    @location(0) uv: vec2f,
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> Vertex {
    let uv = vec2f(f32(i & 1u), f32(i >> 1u));
    let offset = (uv - layer.anchor) * layer.extent;
    let r = layer.rotation;
    let xy = layer.position + mat2x2f(r, vec2f(-r.y, r.x)) * offset;
    return Vertex(vec4f(xy / layer.canvas * vec2f(2,-2) + vec2f(-1,1), 0, 1), uv);
}

@fragment fn fs(v: Vertex) -> @location(0) vec4f {
    // Quantize the premultiplied source before hardware blending. Otherwise
    // identical samples can land one code apart on different adapters.
    let rgba = textureSample(picture, linear, v.uv) * layer.alpha;
    return round(rgba * 255.0) / 255.0;
}
