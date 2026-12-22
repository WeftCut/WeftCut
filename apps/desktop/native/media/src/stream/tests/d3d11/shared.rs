use super::*;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use weftcut_color::{Conversion, Matrix, Primaries};
use weftcut_d3d::{AcquireError, KeyedMutexGuard};
use windows::Win32::{
    Foundation::{CompareObjectHandles, HANDLE},
    Graphics::{
        Direct3D11::*,
        Dxgi::{Common::DXGI_FORMAT_R8G8B8A8_UNORM, IDXGIKeyedMutex},
    },
};

fn conversion() -> Conversion {
    Conversion::new(Matrix::Bt709, false, Primaries::Bt709)
}

struct Reader {
    context: ID3D11DeviceContext,
    texture: ID3D11Texture2D,
    mutex: IDXGIKeyedMutex,
    scratch: ID3D11Texture2D,
}

impl Reader {
    fn new(id: &str, handle: &OwnedHandle, size: (u32, u32)) -> Self {
        let device: ID3D11Device1 = d3d11va::create_device(id).unwrap().cast().unwrap();
        // SAFETY: the test owns this independent device and borrows a live
        // NT handle. The returned wrappers own their COM references.
        unsafe {
            let texture: ID3D11Texture2D = device
                .OpenSharedResource1(HANDLE(handle.as_raw_handle()))
                .unwrap();
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&mut desc);
            assert_eq!((desc.Width, desc.Height), size);
            assert_eq!(desc.Format, DXGI_FORMAT_R8G8B8A8_UNORM);
            assert_eq!(
                (
                    desc.ArraySize,
                    desc.MipLevels,
                    desc.SampleDesc.Count,
                    desc.SampleDesc.Quality
                ),
                (1, 1, 1, 0)
            );
            let mut scratch = None;
            device
                .CreateTexture2D(
                    &D3D11_TEXTURE2D_DESC {
                        Usage: D3D11_USAGE_STAGING,
                        BindFlags: 0,
                        MiscFlags: 0,
                        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                        ..desc
                    },
                    None,
                    Some(&mut scratch),
                )
                .unwrap();
            Self {
                context: device.GetImmediateContext().unwrap(),
                mutex: texture.cast().unwrap(),
                texture,
                scratch: scratch.unwrap(),
            }
        }
    }

    fn pixels(&self) -> Vec<u8> {
        // SAFETY: both resources belong to this reader. Keep the shared
        // resource locked through submission. Read only the mapped active
        // rows of the private staging copy before unmapping it.
        unsafe {
            let guard = KeyedMutexGuard::acquire(&self.mutex, 0, 30_000).unwrap();
            self.context.CopyResource(&self.scratch, &self.texture);
            self.context.Flush();
            guard.release().unwrap();
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            self.scratch.GetDesc(&mut desc);
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(&self.scratch, 0, D3D11_MAP_READ, 0, Some(&mut map))
                .unwrap();
            let mut bytes = Vec::new();
            for y in 0..desc.Height {
                let row = map
                    .pData
                    .cast::<u8>()
                    .add(y as usize * map.RowPitch as usize);
                bytes.extend_from_slice(std::slice::from_raw_parts(row, desc.Width as usize * 4));
            }
            self.context.Unmap(&self.scratch, 0);
            bytes
        }
    }
}

// Half a code for round-to-nearest plus the BT.709 affine shader's
// f32 arithmetic. With normalized inputs, all coefficients below two
// and no power step, 32 unit-scale epsilons cover fetch, normalization,
// the three-term sum and scaling to codes, including fused operations.
const ROUNDING: f64 = 0.5 + 32. * f32::EPSILON as f64 * 255.;

fn difference(bytes: &[u8], samples: &SwFrame) -> f64 {
    let w = samples.width as usize;
    let area = w * samples.height as usize;
    let (y, uv) = samples.data.split_at(area);
    assert_eq!(bytes.len(), 4 * area);
    let conversion = conversion();
    let mut worst = 0.0_f64;
    for (i, pixel) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let c = (i / w / 2) * w + (i % w / 2) * 2;
        let rgb = conversion.reference([y[i], uv[c], uv[c + 1]]);
        assert_eq!(pixel[3], 255, "non-opaque pixel {i}");
        for (actual, expected) in pixel.iter().zip(rgb) {
            worst = worst.max((f64::from(*actual) - expected * 255.).abs());
        }
    }
    worst
}

#[test]
fn every_nv12_slice_and_seek_landing_is_visible_on_another_device() {
    let Some(id) = gpu() else { return };
    let decoder = Hardware::D3d11(id.clone());
    for &path in CLIPS {
        let Some(mut hw) = decoder.clip(path, SwOutFormat::Nv12) else {
            continue;
        };
        if path == TINY_HEVC10 {
            let detail = fails(
                hw.enable_shared(conversion(), &live()),
                Operation::Open,
                Kind::Negotiation,
            );
            assert!(detail.contains("P010"));
            continue;
        }
        let mut cpu = open(path);
        let handle = hw.enable_shared(conversion(), &live()).unwrap();
        let reader = Reader::new(&id, &handle, (cpu.info.width, cpu.info.height));
        let mut worst = 0.0_f64;
        let mut conversion_error = 0.0_f64;
        let mut compare =
            |hw: &mut Stream, selection: &Frame, cpu: &mut Stream, reference: Frame| {
                assert_eq!(selection.pts_us(), reference.pts_us());
                let samples = cpu.materialise(&reference, &live()).unwrap();
                calls();
                hw.materialise_shared(selection, &live()).unwrap();
                let log = calls();
                assert!(!log.contains(&Call::Transfer) && !log.contains(&Call::Pack));
                let bytes = reader.pixels();
                let error = difference(&bytes, &samples);
                worst = worst.max(error);
                // MPEG-2 permits different inverse DCT rounding. Measure
                // the software delta too, then isolate conversion using
                // a test-only transfer of this exact decoder slice.
                let error = if matches!(path, TINY_MPEG2 | PS_25) {
                    difference(&bytes, &hw.materialise(selection, &live()).unwrap())
                } else {
                    error
                };
                conversion_error = conversion_error.max(error);
                assert!(
                    error <= ROUNDING,
                    "{path} at {}: {error} codes",
                    selection.pts_us()
                );
            };
        let mut times = Vec::new();
        let mut next = hw.next_frame(&live()).unwrap();
        while let Some(reference) = cpu.next_frame(&live()).unwrap() {
            let selected = next.take().unwrap();
            next = hw.next_frame(&live()).unwrap();
            times.push(reference.pts_us());
            compare(&mut hw, &selected, &mut cpu, reference);
        }
        assert!(next.is_none());
        let mut landings = 0;
        for target in hardware::targets(&times) {
            match (
                hw.seek_at_or_before(target, &live()).unwrap(),
                cpu.seek_at_or_before(target, &live()).unwrap(),
            ) {
                (Landing::BeforeFirst, Landing::BeforeFirst) => (),
                (Landing::Frame(f), Landing::Frame(r)) => {
                    compare(&mut hw, &f, &mut cpu, r);
                    landings += 1;
                }
                _ => panic!("different landing at {target}"),
            }
        }
        eprintln!(
            "{path} walk={} landings={landings} software={worst} conversion={conversion_error}",
            times.len()
        );
    }
}

#[test]
fn duplicate_survives_source_close_and_the_decoder_device_is_released() {
    let Some(id) = gpu() else { return };
    for stream_first in [true, false] {
        let mut s = hardware(TINY_H264, &id);
        let handle = s.enable_shared(conversion(), &live()).unwrap();
        let duplicate = handle.try_clone().unwrap();
        let size = (s.info.width, s.info.height);
        let frame = s.next_frame(&live()).unwrap().unwrap();
        s.materialise_shared(&frame, &live()).unwrap();
        let witness = device(&frame).clone();
        let original = s.shared.as_ref().unwrap().target.handle();
        if stream_first {
            drop(s);
            drop(frame);
            drop(handle);
        } else {
            drop(handle);
            drop(frame);
            drop(s);
        }
        // SAFETY: the duplicate remains live as an identity witness even
        // if Windows has already reused the original handle's numeric value.
        assert!(
            !unsafe { CompareObjectHandles(original, HANDLE(duplicate.as_raw_handle())) }.as_bool()
        );
        // SAFETY: the witness owns one reference, consumed by this Release.
        let release = witness.vtable().base__.Release;
        assert_eq!(unsafe { release(witness.into_raw()) }, 0);
        let bytes = Reader::new(&id, &duplicate, size).pixels();
        let mut cpu = open(TINY_H264);
        let first = cpu.next_frame(&live()).unwrap().unwrap();
        assert!(difference(&bytes, &cpu.materialise(&first, &live()).unwrap()) <= ROUNDING);
    }
}

#[test]
fn only_an_owned_positioned_frame_can_write_the_one_target() {
    let Some(id) = gpu() else { return };
    let mut s = hardware(TINY_H264, &id);
    let handle = s.enable_shared(conversion(), &live()).unwrap();
    fails(
        s.enable_shared(conversion(), &live()),
        Operation::Open,
        Kind::Descriptor,
    );
    let mut other = hardware(TINY_H264, &id);
    let foreign = other.next_frame(&live()).unwrap().unwrap();
    fails(
        s.materialise_shared(&foreign, &live()),
        Operation::Convert,
        Kind::Descriptor,
    );
    let frame = s.next_frame(&live()).unwrap().unwrap();
    let reader = Reader::new(&id, &handle, (s.info.width, s.info.height));
    let mutex = reader.mutex.clone();
    HOOK.replace(Some(Box::new(move |call, _| {
        if call == Call::Draw {
            // SAFETY: the independent reader was created on this test thread.
            assert_eq!(
                unsafe { KeyedMutexGuard::acquire(&mutex, 0, 0) }.err(),
                Some(AcquireError::Timeout)
            );
        }
        None
    })));
    calls();
    s.materialise_shared(&frame, &live()).unwrap();
    assert_eq!(calls(), [Call::Draw]);
    HOOK.replace(None);
    s.info.width += 2;
    fails(
        s.materialise_shared(&frame, &live()),
        Operation::Convert,
        Kind::Descriptor,
    );
    interrupted(s.seek_at_or_before(0, &cancelled()), true);
    fails(
        s.materialise_shared(&frame, &live()),
        Operation::Seek,
        Kind::NeedsSeek,
    );
}

#[test]
fn mirror_locks_the_decoders_actual_immediate_context() {
    use std::{cell::Cell, ffi::c_void};
    let Some(id) = gpu() else { return };
    let mut stream = hardware(TINY_H264, &id);
    let frame = stream.next_frame(&live()).unwrap().unwrap();
    let surface = d3d11va::surface(&frame).unwrap();
    let d = device(&frame);
    {
        let locked = surface.hw.lock().unwrap();
        // SAFETY: the retained frame owns the device and immediate context.
        // The FFmpeg guard covers both queries on this owner thread.
        unsafe {
            assert_eq!(&locked.context.GetDevice().unwrap(), d);
            assert_eq!(&d.GetImmediateContext().unwrap(), locked.context);
        }
    }

    // FFmpeg's recursive mutex has no public ownership query. Exercise
    // the same guard with an observable callback pair on a private copy.
    unsafe extern "C" fn acquire(data: *mut c_void) {
        // SAFETY: the probe supplies a live thread-local flag to this
        // synchronous callback and to its paired release.
        unsafe { &*data.cast::<Cell<bool>>() }.set(true);
    }
    unsafe extern "C" fn release(data: *mut c_void) {
        // SAFETY: the probe retains the same flag until after guard drop.
        unsafe { &*data.cast::<Cell<bool>>() }.set(false);
    }
    let flag = Cell::new(false);
    let probe = DeviceContext {
        lock: Some(acquire),
        unlock: Some(release),
        lock_ctx: std::ptr::from_ref(&flag).cast_mut().cast(),
        ..*surface.hw
    };
    let held = probe.lock().unwrap();
    assert!(flag.get());
    drop(held);
    assert!(!flag.get());
}

#[test]
fn invalid_slice_fails_before_drawing_even_during_cancellation() {
    let Some(id) = gpu() else { return };
    let mut stream = hardware(TINY_H264, &id);
    let _handle = stream.enable_shared(conversion(), &live()).unwrap();
    let mut frame = stream.next_frame(&live()).unwrap().unwrap();
    // SAFETY: this frame exclusively owns its data slots. Replace only
    // the integer index, restoring it before the frame returns to FFmpeg.
    let raw = unsafe { frame.video.as_mut_ptr() };
    // SAFETY: the test owns the live frame and its pool supplies the
    // first index beyond this fixed array.
    let invalid = std::ptr::without_provenance_mut(pool(&frame).initial_pool_size as usize);
    let old = unsafe { std::mem::replace(&mut (*raw).data[1], invalid) };
    let stopped = Arc::new(AtomicBool::new(false));
    let flag = stopped.clone();
    let token: Cancel = Arc::new(move || flag.swap(true, Ordering::Relaxed));
    calls();
    let result = stream.materialise_shared(&frame, &token);
    // SAFETY: materialisation borrows the frame without replacing it.
    unsafe { (*raw).data[1] = old };
    assert!(stopped.load(Ordering::Relaxed));
    fails(result, Operation::Transfer, Kind::Surface);
    assert!(!calls().contains(&Call::Draw));
}
