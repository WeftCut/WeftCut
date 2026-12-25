// LANDMINE: The driver may truncate stores to half instead of rounding.
// The taps sum to .999999, so even a flat colour can lose a half-float
// step per pass, about one 8-bit code across the capture and eight passes.
fn nearest_half(rgba: vec4f) -> vec4f {
    // Eleven significant bits, with fixed 2^-24 spacing for subnormals.
    let shift = vec4i(11) - max(frexp(rgba).exp, vec4i(-13));
    return ldexp(round(ldexp(rgba, shift)), -shift);
}

@fragment fn capture(@builtin(position) p: vec4f) -> @location(0) vec4f {
    let sample = project(p);
    let area = coverage(sample.centre, sample.rotation, layer.crop);
    return nearest_half(adjustments(sample.rgba * area, layer.effects.x));
}

// Capture has applied tint and the parent owns any transition. In these
// passes tint holds the target-pixel rectangle and transition.xy holds
// the tap spacing per unit strength.
@vertex fn filter_vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let uv = vec2f(f32(i & 1u), f32(i >> 1u));
    let xy = layer.tint.xy + uv * layer.tint.zw;
    return vec4f(xy / layer.canvas * vec2f(2,-2) + vec2f(-1,1), 0, 1);
}

fn tap(p: vec2f) -> vec4f {
    let centre = clamp(p, vec2f(.5), layer.tint.zw - .5);
    return textureSampleLevel(picture, linear, centre / vec2f(textureDimensions(picture)), 0.);
}

@fragment fn blur(@builtin(position) p: vec4f) -> @location(0) vec4f {
    let xy = p.xy - layer.tint.xy;
    let delta = layer.transition.xy * chain[layer.effects.x].amount;
    let sum = .153388 * tap(xy - 2. * delta)
            + .221461 * tap(xy - delta)
            + .250301 * tap(xy)
            + .221461 * tap(xy + delta)
            + .153388 * tap(xy + 2. * delta);
    var rgba = adjustments(sum, layer.effects.x + 1u);
    if any(layer.crop != vec4f(0., 0., 1., 1.)) {
        let r = layer.rotation;
        let rotation = mat2x2f(r, vec2f(-r.y, r.x));
        let centre = (p.xy * layer.pixel - layer.position) * rotation;
        rgba *= coverage(centre, rotation, layer.crop);
    }
    return nearest_half(rgba);
}
