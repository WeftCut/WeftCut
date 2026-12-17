@group(0) @binding(0) var yTex: texture_2d<f32>;
@group(0) @binding(1) var uvTex: texture_2d<f32>;
@group(0) @binding(2) var dst: texture_storage_2d<rgba8unorm,write>;

@compute @workgroup_size(16,16)
fn main(@builtin(global_invocation_id) gid: vec3u) {
    if any(gid.xy >= textureDimensions(dst)) { return; }
    let p = vec2i(gid.xy);
    let y = (textureLoad(yTex,p,0).r*255.0 - 16.0) / 219.0;
    let uv = (textureLoad(uvTex,p/2,0).rg*255.0 - 128.0) / 224.0;
    let rgb = vec3f(y+1.5748*uv.y, y-0.18732427*uv.x-0.46812427*uv.y, y+1.8556*uv.x);
    textureStore(dst,p,vec4f(rgb,1.0));
}
