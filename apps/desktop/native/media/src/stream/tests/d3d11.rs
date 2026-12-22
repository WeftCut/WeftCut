use super::hardware::{Hardware, CLIPS};
use super::*;
use crate::stream::d3d11va::DeviceContext;
use weftcut_d3d::{luid_string, test_support::skip_without_hardware};
use windows::core::Interface;
use windows::Win32::Graphics::{
    Direct3D11::{ID3D11Device, ID3D11Texture2D, D3D11_TEXTURE2D_DESC},
    Dxgi::{
        Common::{DXGI_FORMAT_NV12, DXGI_FORMAT_P010},
        CreateDXGIFactory1, IDXGIDevice, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
        DXGI_ERROR_NOT_FOUND,
    },
};

fn adapters() -> Vec<(String, bool)> {
    let mut result = Vec::new();
    // SAFETY: DXGI owns the returned interfaces until their Rust wrappers
    // drop. Each query uses a live factory or adapter on this thread.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().unwrap();
        for i in 0.. {
            match factory.EnumAdapters1(i) {
                Ok(a) => {
                    let d = a.GetDesc1().unwrap();
                    let software = d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0;
                    result.push((luid_string(d.AdapterLuid), software));
                }
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => panic!("{e}"),
            }
        }
    }
    result
}

pub(super) fn gpu() -> Option<String> {
    let id = adapters()
        .into_iter()
        .find_map(|(id, sw)| (!sw).then_some(id));
    if id.is_none() {
        skip_without_hardware("D3D11 hardware adapter");
    }
    id
}

fn attempt(path: &str, id: &str, format: SwOutFormat, token: &Cancel) -> Result<Stream, Error> {
    Stream::open_d3d11(path, id, format, PlaneColor::BT709_LIMITED, token)
}

fn hardware(path: &str, id: &str) -> Stream {
    attempt(path, id, SwOutFormat::Nv12, &live()).unwrap()
}

#[test]
fn missing_and_software_adapters_are_refused() {
    let all = adapters();
    let absent = (0..)
        .map(|i| format!("00000000:{i:08x}"))
        .find(|name| !all.iter().any(|(id, _)| id == name))
        .unwrap();
    for id in [absent, String::new()]
        .into_iter()
        .chain(all.into_iter().filter_map(|(name, sw)| sw.then_some(name)))
    {
        fails(
            attempt(TINY_H264, &id, SwOutFormat::Nv12, &live()),
            Operation::Open,
            Kind::Negotiation,
        );
    }
}

#[test]
fn open_requires_a_first_d3d11_picture() {
    let Some(id) = gpu() else { return };
    assert!(open(TINY_PRORES).next_frame(&live()).unwrap().is_some());
    calls();
    fails(
        attempt(TINY_PRORES, &id, SwOutFormat::Nv12, &live()),
        Operation::Open,
        Kind::Negotiation,
    );
    assert!(!calls().contains(&Call::Codec));
    let mut s = hardware(TINY_H264, &id);
    let software_only = [
        ffs::AVPixelFormat::AV_PIX_FMT_YUV420P,
        ffs::AVPixelFormat::AV_PIX_FMT_NONE,
    ];
    // SAFETY: the live decoder owns the callback and the test supplies
    // a terminated list like the one FFmpeg offers after failed setup.
    let choice = unsafe {
        let codec = s.decoder.as_mut_ptr();
        (*codec).get_format.unwrap()(codec, software_only.as_ptr())
    };
    assert_eq!(choice, ffs::AVPixelFormat::AV_PIX_FMT_NONE);
    assert_eq!(s.info().pixel_format, Some(Pixel::D3D11));
    assert!(s.take_work().frames_decoded > 0);
    let first = s.next_frame(&live()).unwrap().unwrap();
    assert_eq!(first.pixel_format(), Pixel::D3D11);
    assert_eq!(s.take_work().frames_decoded, 0);
}

fn pool(frame: &Frame) -> &ffs::AVHWFramesContext {
    assert_eq!(frame.pixel_format(), Pixel::D3D11);
    // SAFETY: the retained hardware frame owns its pool reference, whose
    // data is an AVHWFramesContext. The borrow ends with the frame.
    unsafe {
        let reference = (*frame.video.as_ptr()).hw_frames_ctx.as_ref().unwrap();
        reference
            .data
            .cast::<ffs::AVHWFramesContext>()
            .as_ref()
            .unwrap()
    }
}

fn device(frame: &Frame) -> &ID3D11Device {
    let frames = pool(frame);
    // SAFETY: this D3D11 pool retains the parent AVHWDeviceContext, which
    // owns the ID3D11Device. Borrow the interface only for the frame's life.
    unsafe {
        let raw = (*frames.device_ctx).hwctx.cast::<DeviceContext>();
        ID3D11Device::from_raw_borrowed(&(*raw).device).unwrap()
    }
}

#[test]
fn decoded_texture_matches_the_named_device_and_pool() {
    let Some(id) = gpu() else { return };
    let decoder = Hardware::D3d11(id.clone());
    for &path in CLIPS {
        let Some(mut s) = decoder.clip(path, SwOutFormat::Nv12) else {
            continue;
        };
        let first = s.next_frame(&live()).unwrap().unwrap();
        let d = device(&first);
        let dxgi: IDXGIDevice = d.cast().unwrap();
        // SAFETY: the DXGI device and its returned adapter own their references.
        let desc = unsafe { dxgi.GetAdapter().unwrap().GetDesc().unwrap() };
        assert_eq!(luid_string(desc.AdapterLuid), id);
        let expected = match s.info().surface_format {
            Some(Pixel::P010LE) => DXGI_FORMAT_P010,
            Some(Pixel::NV12) => DXGI_FORMAT_NV12,
            other => panic!("unexpected layout {other:?}"),
        };
        let frames = pool(&first);
        let mut texture = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: FFmpeg's D3D11 frame owns data[0] through its buffer,
        // and encodes the array index in data[1]. Both stay live under first.
        let slice = unsafe {
            let raw = &*first.video.as_ptr();
            let ptr = raw.data[0].cast();
            let tex = ID3D11Texture2D::from_raw_borrowed(&ptr).unwrap();
            assert_eq!(&tex.GetDevice().unwrap(), d);
            tex.GetDesc(&mut texture);
            raw.data[1].addr()
        };
        assert_eq!(texture.Format, expected);
        assert_eq!(
            texture.ArraySize,
            u32::try_from(frames.initial_pool_size).unwrap()
        );
        assert!(slice < texture.ArraySize as usize);
    }
}

#[test]
fn fixed_pool_reserves_and_enforces_the_held_frame_limit() {
    let Some(id) = gpu() else { return };
    let decoder = Hardware::D3d11(id);
    for path in [TS_25, TINY_HEVC10, TINY_MPEG2] {
        let Some(mut s) = decoder.clip(path, SwOutFormat::Nv12) else {
            continue;
        };
        // SAFETY: the open decoder retains its context for the field read.
        assert_eq!(
            unsafe { (*s.decoder.as_ptr()).extra_hw_frames },
            HELD_FRAMES
        );
        let held: Vec<_> = (0..HELD_FRAMES)
            .map(|_| s.next_frame(&live()).unwrap().unwrap())
            .collect();
        assert!(pool(&held[0]).initial_pool_size > HELD_FRAMES);
        fails(s.next_frame(&live()), Operation::Decode, Kind::Descriptor);
    }
}

#[test]
fn last_frame_and_stream_release_the_device_in_either_order() {
    let Some(id) = gpu() else { return };
    for stream_first in [true, false] {
        let mut s = hardware(TINY_H264, &id);
        let frame = s.next_frame(&live()).unwrap().unwrap();
        s.materialise(&frame, &live()).unwrap();
        let witness = device(&frame).clone();
        if stream_first {
            drop(s);
            assert_eq!(device(&frame), &witness);
            drop(frame);
        } else {
            drop(frame);
            drop(s);
        }
        // SAFETY: into_raw transfers the test's own AddRef to this single
        // Release. No remaining borrow is used after it returns.
        let release = witness.vtable().base__.Release;
        let remaining = unsafe { release(witness.into_raw()) };
        assert_eq!(remaining, 0, "decoder device still retained");
    }
}

fn bytes(s: &mut Stream, frame: Frame) -> (i64, Vec<u8>) {
    (frame.pts_us(), s.materialise(&frame, &live()).unwrap().data)
}

fn first(s: &mut Stream) -> (i64, Vec<u8>) {
    let frame = s.next_frame(&live()).unwrap().unwrap();
    bytes(s, frame)
}

fn landed(s: &mut Stream, result: Landing) -> (i64, Vec<u8>) {
    let Landing::Frame(frame) = result else {
        panic!("missing landing")
    };
    bytes(s, frame)
}

fn sweep(needs_seek: bool, mut run: impl FnMut(&Cancel) -> Result<(), Error>) {
    use std::sync::atomic::AtomicUsize;
    for k in 1.. {
        let polls = Arc::new(AtomicUsize::new(0));
        let counter = polls.clone();
        let token: Cancel = Arc::new(move || counter.fetch_add(1, Ordering::Relaxed) + 1 >= k);
        let result = run(&token);
        if polls.load(Ordering::Relaxed) < k {
            assert!(k > 1);
            return result.unwrap();
        }
        assert!(
            matches!(result, Err(Error::Interrupted { needs_seek: lost }) if lost == needs_seek),
            "poll {k}: {result:?}"
        );
    }
}

#[test]
fn every_open_interruption_allows_a_fresh_first_picture() {
    let Some(id) = gpu() else { return };
    let expected = first(&mut open(TINY_H264));
    sweep(false, |token| {
        let result = attempt(TINY_H264, &id, SwOutFormat::Nv12, token);
        let mut s = match result {
            Err(e) => {
                assert!(first(&mut hardware(TINY_H264, &id)) == expected);
                return Err(e);
            }
            Ok(s) => s,
        };
        assert!(first(&mut s) == expected);
        Ok(())
    });
}

#[test]
fn every_seek_interruption_requires_and_recovers_the_same_landing() {
    let Some(id) = gpu() else { return };
    let target = read_through(TS_25).last().unwrap().0;
    let mut cpu = open(TS_25);
    let reference = cpu.seek_at_or_before(target, &live()).unwrap();
    let expected = landed(&mut cpu, reference);
    sweep(true, |token| {
        let mut s = hardware(TS_25, &id);
        let landing = match s.seek_at_or_before(target, token) {
            Err(e) => {
                fails(s.next_frame(&live()), Operation::Seek, Kind::NeedsSeek);
                let retry = s.seek_at_or_before(target, &live()).unwrap();
                assert!(landed(&mut s, retry) == expected);
                return Err(e);
            }
            Ok(landing) => landing,
        };
        assert!(landed(&mut s, landing) == expected);
        Ok(())
    });
}

#[test]
fn a_transfer_failure_wins_over_concurrent_cancellation() {
    let Some(id) = gpu() else { return };
    let mut s = hardware(TINY_H264, &id);
    let frame = s.next_frame(&live()).unwrap().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let token: Cancel = Arc::new(move || flag.load(Ordering::Acquire));
    HOOK.replace(Some(Box::new(move |call, _| {
        if call == Call::Transfer {
            stop.store(true, Ordering::Release);
            return Some(AvError::External);
        }
        None
    })));
    fails(
        s.materialise(&frame, &token),
        Operation::Transfer,
        Kind::Surface,
    );
    assert!(token());
}

#[test]
fn d3d11_uses_the_order_checked_receive_path() {
    let Some(id) = gpu() else { return };
    let file = Fixture::reordered(512, 512);
    let mut s = hardware(file.path(), &id);
    let first = s.next_frame(&live()).unwrap().unwrap();
    let second = s.next_frame(&live()).unwrap().unwrap();
    assert!(second.pts_us() > first.pts_us());
    drop(first);
    calls();
    fails(
        s.next_frame(&live()),
        Operation::Decode,
        Kind::UnorderedPresentationTime,
    );
    assert!(calls().contains(&Call::Receive(false)));
}

#[test]
fn high10_is_a_negotiation_failure_on_a_supported_codec() {
    let Some(id) = gpu() else { return };
    // ffmpeg -f lavfi -i testsrc2=size=192x144:rate=25 -frames:v 2 -c:v libx264
    // -pix_fmt yuv420p10le -profile:v high10 tiny_h264_high10.mp4
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/tiny_h264_high10.mp4"
    );
    assert!(open(path).next_frame(&live()).unwrap().is_some());
    fails(
        attempt(path, &id, SwOutFormat::Nv12, &live()),
        Operation::Open,
        Kind::Negotiation,
    );
}
