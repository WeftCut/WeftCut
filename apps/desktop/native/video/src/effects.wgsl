// Each record starts with the EffectKind opcode followed by its f32 parameters.
@group(1) @binding(0) var<storage, read> chain: array<u32>;

fn param(i: u32) -> f32 { return bitcast<f32>(chain[i]); }

const luma = vec3f(.2126, .7152, .0722);

fn highlights(src: vec4f, percent: f32) -> vec4f {
    let amount = clamp(percent, -1., 1.);
    if amount == 0. || src.a < .0001 { return src; }
    let rgb = saturate(src.rgb / src.a);
    let peak = max(rgb.r, max(rgb.g, rgb.b));
    let tone = .5 * (dot(rgb, luma) + peak);
    if tone <= .45 { return src; }
    let t = (tone - .45) / .55;
    var weight = 1.6 * t * t;
    if amount > 0. { weight = pow(t, 1.25); }
    let mapped = tone + .55 * amount * weight * (1. - t);
    let scale = min(mapped / tone, 1. / peak);
    return vec4f(rgb * scale * src.a, src.a);
}

fn adjust(src: vec4f, i: u32) -> vec4f {
    // Premultiplication cancels the matrix filters' divide by alpha.
    // Their additive offset still needs the factor of alpha.
    let amount = param(i + 1u) * .01;
    let gain = 1. + amount;
    switch chain[i] {
        case 0u: { return vec4f(src.rgb * gain, src.a); }
        case 1u: { return vec4f(src.rgb * gain - .5 * amount * src.a, src.a); }
        case 2u: { return vec4f(mix(vec3f(dot(src.rgb, luma)), src.rgb, gain), src.a); }
        default: { return highlights(src, amount); }
    }
}

fn adjustments(src: vec4f, start: u32) -> vec4f {
    var rgba = saturate(src);
    for (var i = start; i < layer.effects.y; i += 2u) {
        // Pixi's intermediate clamps premultiplied channels independently of alpha.
        rgba = saturate(adjust(rgba, i));
    }
    return rgba;
}

@fragment fn filtered(@builtin(position) p: vec4f) -> @location(0) vec4f {
    let sample = project(p);
    let area = coverage(sample.centre, sample.rotation, vec4f(0., 0., 1., 1.));
    if area <= 0. { return vec4f(0.); }
    let rgba = adjustments(sample.rgba * area, layer.effects.x);
    // Only remove the fraction lost to crop. The quad edge already contributed once.
    let kept = coverage(sample.centre, sample.rotation, layer.crop);
    return rgba * (kept / area);
}
