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
    pixel: vec2f,
    effects: vec2u,
}
@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;
var<immediate> layer: Layer;
@group(0) @binding(2) var incoming: texture_2d<f32>;

// Green's theorem: integrate height along the four directed pixel edges.
// Clip the x interval, then integrate the linear y ramp clamped to the crop.
// Cropping both axes in the same integral includes corners and thin strips.
fn strip(a: vec2f, b: vec2f, lo: vec2f, hi: vec2f) -> f32 {
    let x = clamp(vec2f(a.x, b.x), vec2f(lo.x), vec2f(hi.x));
    let dx = x.x - x.y;
    if dx == 0. { return 0.; }
    let y = mix(vec2f(a.y), vec2f(b.y), (x - a.x) / (b.x - a.x));
    let low = min(y.x, y.y);
    let high = max(y.x, y.y);
    let height = hi.y - lo.y;
    if low >= hi.y { return dx * height; }
    if high <= lo.y { return 0.; }
    if high == low { return dx * (low - lo.y); }
    let start = max(low, lo.y);
    let end = min(high, hi.y);
    let trapezoid = .5 * ((start - lo.y) + (end - lo.y)) * (end - start);
    let rectangle = (high - end) * height;
    return dx * ((rectangle + trapezoid) / (high - low));
}

fn coverage(centre: vec2f, rotation: mat2x2f, crop: vec4f) -> f32 {
    let a = (crop.xy - layer.anchor) * layer.extent - centre;
    let b = (crop.zw - layer.anchor) * layer.extent - centre;
    let lo = min(a, b);
    let hi = max(a, b);
    let r = abs(layer.rotation);
    let radius = mat2x2f(r, r.yx) * layer.pixel * .5;
    let area = layer.pixel.x * layer.pixel.y;
    if all(lo <= -radius) && all(hi >= radius) { return 1.; }
    if any(lo >= radius) || any(hi <= -radius) { return 0.; }
    if r.x == 0. || r.y == 0. {
        let width = min(hi, radius) - max(lo, -radius);
        return width.x * width.y / area;
    }

    let u = (-.5 * layer.pixel) * rotation;
    let v = (vec2f(.5, -.5) * layer.pixel) * rotation;
    let lower = max(lo, -radius);
    let upper = min(hi, radius);
    return saturate((strip(u, v, lower, upper) + strip(v, -u, lower, upper)
                  + strip(-u, -v, lower, upper) + strip(-v, u, lower, upper)) / area);
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    // Expand by the longer pixel axis to cover at least half the diagonal.
    // sign(0) leaves coincident vertices, so collapsed quads have no fragments.
    let uv = vec2f(f32(i & 1u), f32(i >> 1u));
    let offset = (uv - layer.anchor) * layer.extent + (2. * uv - 1.) * sign(layer.extent) * max(layer.pixel.x, layer.pixel.y);
    let r = layer.rotation;
    let xy = layer.position + mat2x2f(r, vec2f(-r.y, r.x)) * offset;
    return vec4f(xy / layer.canvas * vec2f(2,-2) + vec2f(-1,1), 0, 1);
}

struct Sample {
    rotation: mat2x2f,
    centre: vec2f,
    uv: vec2f,
    rgba: vec4f,
}

fn project(p: vec4f) -> Sample {
    // From the pixel centre: interpolating across the larger quad is not exact
    // enough to land an unscaled picture on its own texels.
    let r = layer.rotation;
    let rotation = mat2x2f(r, vec2f(-r.y, r.x));
    let centre = (p.xy * layer.pixel - layer.position) * rotation;
    let uv = centre / layer.extent + layer.anchor;
    let rgba = textureSampleLevel(picture, linear, uv, 0.) * layer.tint * layer.alpha;
    return Sample(rotation, centre, uv, rgba);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
    let sample = project(p);
    let uv = sample.uv;
    var rgba = sample.rgba * coverage(sample.centre, sample.rotation, layer.crop);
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
