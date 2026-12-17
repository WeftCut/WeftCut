use objc2::{rc::Retained, runtime::ProtocolObject};
use objc2_metal::{MTLTexture, MTLTextureType};
use serde_json::json;
use std::{
    ffi::{c_char, c_void, CString},
    ptr,
    time::Instant,
};
use weftcut_video::{
    compositor::{wgpu::*, Compositor},
    Snapshot,
};
#[allow(dead_code)]
#[path = "../../apps/desktop/native/decode/src/color.rs"]
mod color;

type Ptr = *mut c_void;
type Metal = hal::api::Metal;
extern "C" {
    fn open_video(path: *const c_char, gpu: Ptr) -> Ptr;
    fn close_video(c: Ptr);
    fn next_picture(c: Ptr, size: *mut u32, pts: *mut i64) -> i32;
    fn plane_texture(c: Ptr, i: usize, lease: *mut Ptr) -> Ptr;
    fn release_plane(p: Ptr);
    fn read_planes(c: Ptr, dst: *mut u8, capacity: usize) -> i32;
    fn outstanding() -> i32;
}
struct Stream(Ptr);
impl Drop for Stream {
    fn drop(&mut self) {
        unsafe { close_video(self.0) }
    }
}
fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1e3
}
fn snapshot(w: u32, h: u32) -> Snapshot {
    let value = |v: i32| json!({"mode":"Static","value":v});
    let params = json!({"kind":"VideoClip","media":"input","blend_mode":"Normal",
 "src_in_us":0,"src_out_us":4000000,"opacity":value(1),
 "transform":{"position":{"mode":"XY","x":value(0),"y":value(0)},"anchor_x":value(0),"anchor_y":value(0),
 "scale_x":value(1),"scale_y":value(1),"rotation_deg":value(0)}});
    let project = json!({"schema_version":8,"root_id":"root",
 "media_pool":{"input":{"metadata":{"video":{"width":w,"height":h,"pix_fmt":"yuv420p","color_range":"tv",
 "color_transfer":"bt709","color_primaries":"bt709","color_matrix":"bt709"}}}},
 "compositions":{"root":{"width":w,"height":h,"duration_us":4000000,"fps":{"num":30,"den":1},"color_space":"Bt709",
 "transitions":[],"tracks":[{"enabled":true,"layers":[{"enabled":true,"id":"a","t_start_us":0,"t_end_us":4000000,"params":params}]}]}}});
    Snapshot::from_project(&project, |_| Ok("input.mp4".into())).unwrap()
}
fn desc(w: u32, h: u32, format: TextureFormat, usage: TextureUsages) -> TextureDescriptor<'static> {
    TextureDescriptor {
        label: None,
        texture_binding_view_dimension: None,
        size: Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format,
        usage,
        view_formats: &[],
    }
}
fn write(q: &Queue, t: &Texture, bytes: &[u8], pitch: u32) {
    q.write_texture(
        t.as_image_copy(),
        bytes,
        TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(pitch),
            rows_per_image: None,
        },
        t.size(),
    )
}
fn import(device: &Device, c: &Stream, i: usize, d: &TextureDescriptor) -> Texture {
    let mut lease = ptr::null_mut();
    // SAFETY: plane_texture checks the originating MTLDevice, IOSurface, index,
    // dimensions and format. Its +1 texture and +1 backing lease move separately.
    unsafe {
        let p = plane_texture(c.0, i, &mut lease);
        assert!(
            !p.is_null() && !lease.is_null(),
            "CVMetalTexture import failed"
        );
        let raw = Retained::<ProtocolObject<dyn MTLTexture>>::from_raw(p.cast()).unwrap();
        let ticket = lease as usize;
        let raw = hal::metal::Device::texture_from_raw(
            raw,
            d.format,
            MTLTextureType::Type2D,
            1,
            1,
            hal::CopyExtent {
                width: d.size.width,
                height: d.size.height,
                depth: 1,
            },
            Some(Box::new(move || release_plane(ticket as Ptr))),
        );
        // VideoToolbox has already filled these planes. A first-use clear destroys their content.
        device.create_texture_from_hal::<Metal>(raw, d, TextureUses::UNINITIALIZED, true)
    }
}
fn reference(src: &[u8], dst: &mut [u8], w: usize, h: usize) {
    let cv = color::Conversion::parse("bt709", false, "bt709").unwrap();
    let (y, uv) = src.split_at(w * h);
    for (i, p) in dst.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        let base = (i / w / 2) * w + (i % w / 2) * 2;
        let rgb = cv.reference([y[i], uv[base], uv[base + 1]]);
        p[..3].copy_from_slice(&rgb.map(|x| (x * 255.).round() as u8));
        p[3] = 255;
    }
}
struct Render {
    comp: Compositor,
    pipe: ComputePipeline,
    rgba: Texture,
    layer: weftcut_video::compositor::Layer,
    upload: Option<[Texture; 2]>,
    planes: [TextureDescriptor<'static>; 2],
}
impl Render {
    fn new(d: &Device, q: &Queue, w: u32, h: u32, mode: &str) -> Self {
        let comp = Compositor::new(d.clone(), q.clone(), (w, h)).unwrap();
        let rgba = d.create_texture(&desc(
            w,
            h,
            TextureFormat::Rgba8Unorm,
            TextureUsages::STORAGE_BINDING
                | TextureUsages::TEXTURE_BINDING
                | TextureUsages::COPY_DST,
        ));
        let layer = comp.bind(&rgba, &snapshot(w, h).clips()[0]);
        let module = d.create_shader_module(ShaderModuleDescriptor {
            label: None,
            source: ShaderSource::Wgsl(include_str!("nv12.wgsl").into()),
        });
        let pipe = d.create_compute_pipeline(&ComputePipelineDescriptor {
            label: None,
            layout: None,
            module: &module,
            entry_point: None,
            compilation_options: Default::default(),
            cache: None,
        });
        let usage = TextureUsages::TEXTURE_BINDING;
        let planes = [
            desc(w, h, TextureFormat::R8Unorm, usage),
            desc(w / 2, h / 2, TextureFormat::Rg8Unorm, usage),
        ];
        let upload = (mode == "upload").then(|| {
            planes.clone().map(|mut p| {
                p.usage |= TextureUsages::COPY_DST;
                d.create_texture(&p)
            })
        });
        Self {
            comp,
            pipe,
            rgba,
            layer,
            upload,
            planes,
        }
    }
    fn convert(&self, d: &Device, q: &Queue, views: &[Texture; 2]) {
        let layout = self.pipe.get_bind_group_layout(0);
        let group = d.create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &layout,
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(
                        &views[0].create_view(&Default::default()),
                    ),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::TextureView(
                        &views[1].create_view(&Default::default()),
                    ),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: BindingResource::TextureView(
                        &self.rgba.create_view(&Default::default()),
                    ),
                },
            ],
        });
        let mut enc = d.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.pipe);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(
                self.rgba.width().div_ceil(16),
                self.rgba.height().div_ceil(16),
                1,
            );
        }
        q.submit([enc.finish()]).unwrap();
    }
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    assert!(args.len() == 5, "file surface|upload|cpu frames verify01");
    let mode = args[2].as_str();
    assert!(matches!(mode, "surface" | "upload" | "cpu"));
    let frames = args[3].parse::<usize>().unwrap();
    let verify = args[4] == "1";
    let instance = Instance::new(InstanceDescriptor {
        backends: Backends::METAL,
        ..InstanceDescriptor::new_without_display_handle()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default())).unwrap();
    let (d, q) = pollster::block_on(adapter.request_device(&Default::default())).unwrap();
    let file = CString::new(args[1].as_bytes()).unwrap();
    let v = unsafe {
        let hal = d.as_hal::<Metal>().unwrap();
        Stream(open_video(
            file.as_ptr(),
            Retained::as_ptr(hal.raw_device()) as Ptr,
        ))
    };
    assert!(!v.0.is_null(), "unsupported input or device");
    let mut size = [0; 2];
    let mut pts = 0;
    let next = |sz: &mut [u32; 2], ts: &mut i64| {
        assert_eq!(unsafe { next_picture(v.0, sz.as_mut_ptr(), ts) }, 1)
    };
    next(&mut size, &mut pts);
    let [w, h] = size;
    let pixels = w as usize * h as usize;
    let render = Render::new(&d, &q, w, h, mode);
    let mut r = render;
    let mut yuv = vec![
        0;
        if mode != "surface" || verify {
            pixels * 3 / 2
        } else {
            0
        }
    ];
    let mut rgba = vec![
        0;
        if mode == "cpu" || verify {
            pixels * 4
        } else {
            0
        }
    ];
    let mut worst = 0;
    let mut total_error = 0u64;
    let mut peak = 0;
    let (mut decode, mut ingest, mut draw) = (0., 0., 0.);
    let mut times = Vec::new();
    let mut prev = None;
    let mut distinct = std::collections::BTreeSet::new();
    let warm = if verify { 0 } else { 6 };
    for i in 0..warm + frames {
        let t = Instant::now();
        if i > 0 {
            next(&mut size, &mut pts);
        }
        assert_eq!(size, [w, h]);
        if let Some(last) = prev {
            assert!(pts > last);
        }
        prev = Some(pts);
        let decoded = ms(t);
        if mode != "surface" || verify {
            assert_eq!(unsafe { read_planes(v.0, yuv.as_mut_ptr(), yuv.len()) }, 0);
        }
        if mode == "cpu" || verify {
            reference(&yuv, &mut rgba, w as usize, h as usize)
        }
        match mode {
            "cpu" => write(&q, &r.rgba, &rgba, w * 4),
            "upload" => {
                let planes = r.upload.as_ref().unwrap();
                write(&q, &planes[0], &yuv[..pixels], w);
                write(&q, &planes[1], &yuv[pixels..], w);
                r.convert(&d, &q, planes);
            }
            _ => {
                let planes = [
                    import(&d, &v, 0, &r.planes[0]),
                    import(&d, &v, 1, &r.planes[1]),
                ];
                peak = peak.max(unsafe { outstanding() });
                r.convert(&d, &q, &planes);
            }
        }
        let submitted = ms(t);
        r.comp.draw([&r.layer]).unwrap();
        let elapsed = ms(t);
        if verify {
            let result = r.comp.read_rgba().unwrap();
            assert_eq!(result.len(), rgba.len());
            for (&a, &b) in result.iter().zip(&rgba) {
                let e = a.abs_diff(b);
                worst = worst.max(e);
                total_error += u64::from(e);
            }
            distinct.insert(
                result
                    .iter()
                    .step_by(1999)
                    .fold(0u64, |n, b| n.wrapping_mul(131) + u64::from(*b)),
            );
        }
        if i >= warm {
            decode += decoded;
            ingest += submitted - decoded;
            draw += elapsed - submitted;
            times.push(elapsed);
        }
    }
    drop(r);
    d.poll(PollType::Wait {
        submission_index: None,
        timeout: Some(std::time::Duration::from_secs(10)),
    })
    .unwrap();
    let leftover = unsafe { outstanding() };
    let n = frames as f64;
    times.sort_by(f64::total_cmp);
    println!(
        "{}",
        json!({"mode":mode,"width":w,"height":h,"frames":frames,"verify":verify,"warmup":warm,
 "decodeMs":decode/n,"ingestMs":ingest/n,"drawAndWaitMs":draw/n,
 "meanMs":(decode+ingest+draw)/n,"p95Ms":times[(n*0.95).ceil() as usize-1],
 "peakLeases":peak,"liveAfterDrain":leftover,"outputSignatures":distinct.len(),
 "maxCodeError":verify.then_some(worst),"meanCodeError":verify.then_some(total_error as f64/(pixels as f64*n*4.)),
 "cpuUploadBytesPerFrame":match mode{"upload"=>pixels*3/2,"cpu"=>pixels*4,_=>0}})
    );
    assert_eq!(leftover, 0, "unreleased backing");
    if verify {
        assert!(worst <= 1, "exceeded RGBA8 rounding allowance");
    }
}
