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

fn blur(xy: vec2f, delta: vec2f) -> vec4f {
    return .153388 * tap(xy - 2. * delta)
         + .221461 * tap(xy - delta)
         + .250301 * tap(xy)
         + .221461 * tap(xy + delta)
         + .153388 * tap(xy + 2. * delta);
}

fn detail(xy: vec2f, centre: vec3f) -> vec3f {
    let neighbour = tap(xy);
    if neighbour.a < .0001 { return vec3f(0.); }
    return centre - neighbour.rgb / neighbour.a;
}

fn sharpen(xy: vec2f, amount: f32) -> vec4f {
    let src = tap(xy);
    if amount <= 0. || src.a < .0001 { return src; }
    let centre = src.rgb / src.a;
    let dx = vec2f(layer.transition.x, 0.);
    let dy = vec2f(0., layer.transition.y);
    // As in sharpenSources.ts, differences preserve constant regions exactly.
    let sum = detail(xy + dx, centre) + detail(xy - dx, centre)
            + detail(xy + dy, centre) + detail(xy - dy, centre);
    return vec4f(saturate(centre + sum * (amount * .01)) * src.a, src.a);
}

struct Screen {
    dom: vec3f,
    balance: f32,
    scale: f32,
    black: f32,
    span: f32,
    shrink: f32,
}

fn dominant(k: vec3f) -> vec3f {
    if k.g >= k.r && k.g >= k.b { return vec3f(0., 1., 0.); }
    if k.r >= k.b { return vec3f(1., 0., 0.); }
    return vec3f(0., 0., 1.);
}

fn difference(rgb: vec3f, dom: vec3f, balance: f32) -> f32 {
    let high = rgb * (1. - dom);
    let low = rgb + dom * 2.;
    return dot(rgb, dom) - mix(max(high.r, max(high.g, high.b)), min(low.r, min(low.g, low.b)), balance);
}

fn keyed(xy: vec2f, s: Screen) -> f32 {
    // chromaKeySources.ts measures the screen on premultiplied samples.
    let raw = 1. - difference(tap(xy).rgb, s.dom, s.balance) / s.scale;
    return saturate((raw - s.black) / s.span);
}

fn choked(xy: vec2f, s: Screen) -> f32 {
    let a = keyed(xy, s);
    let radius = abs(s.shrink);
    if radius < .01 { return a; }
    let dx = vec2f(layer.transition.x * radius, 0.);
    let dy = vec2f(0., layer.transition.y * radius);
    let r = keyed(xy + dx, s);
    let l = keyed(xy - dx, s);
    let b = keyed(xy + dy, s);
    let t = keyed(xy - dy, s);
    if s.shrink < 0. { return min(a, min(min(l, r), min(t, b))); }
    return max(a, max(max(l, r), max(t, b)));
}

fn matte(xy: vec2f, s: Screen, feather: f32) -> f32 {
    let a = choked(xy, s);
    if feather < .01 { return a; }
    let dx = vec2f(layer.transition.x * feather, 0.);
    let dy = vec2f(0., layer.transition.y * feather);
    return .2 * (a + choked(xy + dx, s) + choked(xy - dx, s)
                   + choked(xy + dy, s) + choked(xy - dy, s));
}

fn chroma_key(xy: vec2f, i: u32) -> vec4f {
    let key = vec3f(param(i), param(i+1u), param(i+2u));
    let dom = dominant(key);
    let balance = param(i+3u);
    let black = param(i+4u);
    let screen = Screen(dom, balance, max(difference(key, dom, balance), .0001),
                        black, max(param(i+5u) - black, .0001), param(i+8u));
    let alpha = matte(xy, screen, param(i+7u));
    if param(i+9u) > .5 { return vec4f(vec3f(alpha), 1.); }
    let src = tap(xy);
    let fg = max(src.rgb - key * (1. - alpha) * src.a, vec3f(0.));
    let spill = max(difference(fg, dom, .5), 0.) * param(i+6u);
    return vec4f(fg - dom * spill + spill * dot(dom, luma) * .5, alpha * src.a);
}

@fragment fn neighbourhood(@builtin(position) p: vec4f) -> @location(0) vec4f {
    let xy = p.xy - layer.tint.xy;
    let i = layer.effects.x + 1u;
    var start = i + 1u;
    var result: vec4f;
    switch chain[layer.effects.x] {
        case 4u: { result = blur(xy, layer.transition.xy * param(i)); }
        case 5u: { result = sharpen(xy, param(i)); }
        default: {
            result = chroma_key(xy, i);
            start = i + 10u;
        }
    }
    var rgba = adjustments(result, start);
    if any(layer.crop != vec4f(0., 0., 1., 1.)) {
        let r = layer.rotation;
        let rotation = mat2x2f(r, vec2f(-r.y, r.x));
        let centre = (p.xy * layer.pixel - layer.position) * rotation;
        rgba *= coverage(centre, rotation, layer.crop);
    }
    return nearest_half(rgba);
}
