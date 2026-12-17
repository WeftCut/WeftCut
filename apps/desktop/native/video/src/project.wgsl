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

fn extent() -> vec2f {
    return select(layer.extent, vec2f(0.0001), abs(layer.extent) < vec2f(0.0001));
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    // One pixel beyond the picture on every side, where its edge falls off.
    let room = 1. / abs(extent());
    let uv = mix(-room, 1. + room, vec2f(f32(i & 1u), f32(i >> 1u)));
    let offset = (uv - layer.anchor) * layer.extent;
    let r = layer.rotation;
    let xy = layer.position + mat2x2f(r, vec2f(-r.y, r.x)) * offset;
    return vec4f(xy / layer.canvas * vec2f(2,-2) + vec2f(-1,1), 0, 1);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
    // From the pixel centre: interpolating across the larger quad is not exact
    // enough to land an unscaled picture on its own texels.
    let r = layer.rotation;
    let uv = (p.xy - layer.position) * mat2x2f(r, vec2f(-r.y, r.x)) / extent() + layer.anchor;
    let aa = (abs(r.x) + abs(r.y)) / abs(extent());
    // The share of the pixel inside the crop. Both sides count, so a picture
    // thinner than a pixel fades out with its width. The last thousandth goes
    // to rounding: an aligned edge must cover its pixel whole.
    let near = clamp((uv-layer.crop.xy)/aa+.501, vec2f(0.), vec2f(1.));
    let far = clamp((layer.crop.zw-uv)/aa+.501, vec2f(0.), vec2f(1.));
    let coverage = max(near+far-1., vec2f(0.));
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
    return rgba;
}
