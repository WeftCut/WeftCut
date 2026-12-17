#![allow(dead_code)]
include!("main.rs");

extern "C" {
    fn target_texture(gpu: Ptr, w: u32, h: u32, handle: *mut Ptr) -> Ptr;
    fn release_target(handle: Ptr);
}
struct Output(Ptr);
impl Drop for Output {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { release_target(self.0) }
        }
    }
}
struct Player {
    stream: Stream,
    render: Render,
    d: Device,
    q: Queue,
    w: u32,
    h: u32,
}
#[no_mangle]
unsafe extern "C" fn make_player(path: *const c_char, width: u32, height: u32) -> Ptr {
    std::panic::catch_unwind(|| {
        let instance = Instance::new(InstanceDescriptor {
            backends: Backends::METAL,
            ..InstanceDescriptor::new_without_display_handle()
        });
        let a = pollster::block_on(instance.request_adapter(&Default::default())).unwrap();
        let (d, q) = pollster::block_on(a.request_device(&Default::default())).unwrap();
        let stream = Stream(open_video(
            path,
            Retained::as_ptr(d.as_hal::<Metal>().unwrap().raw_device()) as Ptr,
        ));
        assert!(!stream.0.is_null());
        let render = Render::new(&d, &q, width, height, "surface");
        Box::into_raw(Box::new(Player {
            stream,
            render,
            d,
            q,
            w: width,
            h: height,
        })) as Ptr
    })
    .unwrap_or(ptr::null_mut())
}
#[no_mangle]
unsafe extern "C" fn close_player(player: Ptr) {
    drop(Box::from_raw(player as *mut Player))
}
#[no_mangle]
unsafe extern "C" fn draw_next(player: Ptr) -> Ptr {
    std::panic::catch_unwind(|| {
        let p = &mut *(player as *mut Player);
        let (w, h) = (p.w, p.h);
        let mut size = [0; 2];
        let mut pts = 0;
        assert_eq!(next_picture(p.stream.0, size.as_mut_ptr(), &mut pts), 1);
        assert_eq!([w, h], size);
        let r = &p.render;
        let planes = [
            import(&p.d, &p.stream, 0, &r.planes[0]),
            import(&p.d, &p.stream, 1, &r.planes[1]),
        ];
        let mut out = Output(ptr::null_mut());
        let metal = p.d.as_hal::<Metal>().unwrap();
        let raw = target_texture(
            Retained::as_ptr(metal.raw_device()) as Ptr,
            w,
            h,
            &mut out.0,
        );
        drop(metal);
        assert!(!raw.is_null());
        let texture = Retained::<ProtocolObject<dyn MTLTexture>>::from_raw(raw.cast()).unwrap();
        let descriptor = desc(
            w,
            h,
            TextureFormat::Rgba8Unorm,
            TextureUsages::RENDER_ATTACHMENT,
        );
        // SAFETY: the same Metal device creates the single mip RGBA attachment.
        // The render pass clears it before drawing and waits for GPU completion.
        let target = hal::metal::Device::texture_from_raw(
            texture,
            descriptor.format,
            MTLTextureType::Type2D,
            1,
            1,
            hal::CopyExtent {
                width: w,
                height: h,
                depth: 1,
            },
            None,
        );
        let target = p.d.create_texture_from_hal::<Metal>(
            target,
            &descriptor,
            TextureUses::UNINITIALIZED,
            false,
        );
        r.convert(&p.d, &p.q, &planes);
        r.comp.draw_into(&target, [&r.layer]).unwrap();
        let ptr = out.0;
        std::mem::forget(out);
        ptr
    })
    .unwrap_or(ptr::null_mut())
}
