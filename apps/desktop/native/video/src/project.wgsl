struct Layer {
    canvas: vec2f,
    anchor: vec2f,
    position: vec2f,
    extent: vec2f,
    rotation: vec2f,
    alpha: f32,
    crop: vec4f,
    tint: vec4f,
    transition: vec4f,
}
@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;
@group(0) @binding(2) var<uniform> layer: Layer;
@group(0) @binding(3) var incoming: texture_2d<f32>;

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
    let uv = v.uv;
    let aa = max(fwidth(uv), vec2f(0.0000001));
    let coverage = clamp(min(uv-layer.crop.xy, layer.crop.zw-uv)/aa+.5, vec2f(0.), vec2f(1.));
    var rgba = textureSample(picture, linear, uv) * layer.tint * layer.alpha * coverage.x * coverage.y;
    let tr = layer.transition;
    if tr.x > 0. {
        let moving = tr.x == 3.;
        let at = uv + select(vec2f(0.), tr.yz*(1.-tr.w), moving);
        let b = textureSampleLevel(incoming, linear, at, 0.);
        if moving {
            if all(at >= vec2f(0.)) && all(at <= vec2f(1.)) { rgba = b + rgba*(1.-b.a); }
        } else {
            let reveal = step(dot(uv-.5,tr.yz)+.5,tr.w);
            rgba = mix(rgba, b, vec4f(select(tr.w, reveal, tr.x == 2.)));
        }
    }
    return round(rgba * 255.0) / 255.0;
}
