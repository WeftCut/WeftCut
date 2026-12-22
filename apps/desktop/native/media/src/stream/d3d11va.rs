//! D3D11VA device selection and codec attachment.

use super::{ffs, AvError, Error, Frame, Kind, Operation, Pixel};
use std::ffi::c_void;
use windows::core::Interface;
use windows::Win32::{
    Foundation::HMODULE,
    Graphics::{
        Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
        Direct3D11::{
            D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
            D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
        },
        Dxgi::{
            Common::DXGI_FORMAT_NV12, CreateDXGIFactory1, IDXGIFactory1,
            DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND,
        },
    },
};

// Prefix of AVD3D11VADeviceContext in FFmpeg n8.1 libavutil/hwcontext_d3d11va.h.
// libavutil owns the allocation and releases all four interfaces on teardown.
#[repr(C)]
pub(super) struct DeviceContext {
    pub(super) device: *mut c_void,
    pub(super) device_context: *mut c_void,
    pub(super) video_device: *mut c_void,
    pub(super) video_context: *mut c_void,
    pub(super) lock: Option<unsafe extern "C" fn(*mut c_void)>,
    pub(super) unlock: Option<unsafe extern "C" fn(*mut c_void)>,
    pub(super) lock_ctx: *mut c_void,
}

fn negotiation(detail: impl ToString) -> Error {
    Error::failed(Operation::Open, Kind::Negotiation, detail.to_string())
}

pub(super) fn create_device(luid: &str) -> Result<ID3D11Device, Error> {
    // SAFETY: COM wrappers own the factory and each adapter throughout use.
    // UNKNOWN requires the explicit adapter. D3D writes to a live output slot.
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().map_err(negotiation)?;
        for index in 0.. {
            let adapter = match factory.EnumAdapters1(index) {
                Ok(a) => a,
                Err(e) if e.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(e) => return Err(negotiation(e)),
            };
            let desc = adapter.GetDesc1().map_err(negotiation)?;
            if weftcut_d3d::luid_string(desc.AdapterLuid) != luid {
                continue;
            }
            if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                return Err(negotiation("D3D11VA requires a hardware adapter"));
            }
            let mut device = None;
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                None,
            )
            .map_err(negotiation)?;
            return device.ok_or_else(|| negotiation("no D3D11 device returned"));
        }
    }
    Err(negotiation(format!("D3D11 adapter {luid} not found")))
}

const D3D11: ffs::AVPixelFormat = ffs::AVPixelFormat::AV_PIX_FMT_D3D11;
const NONE: ffs::AVPixelFormat = ffs::AVPixelFormat::AV_PIX_FMT_NONE;

unsafe extern "C" fn get_format(
    _: *mut ffs::AVCodecContext,
    mut formats: *const ffs::AVPixelFormat,
) -> ffs::AVPixelFormat {
    // SAFETY: libavcodec supplies a NONE-terminated list valid for this call.
    // It can ask again without D3D11 after a failed hardware initialisation.
    unsafe {
        while *formats != NONE {
            if *formats == D3D11 {
                return D3D11;
            }
            formats = formats.add(1);
        }
    }
    NONE
}

pub(super) fn attach(context: &mut ffmpeg_next::codec::Context, luid: &str) -> Result<(), Error> {
    // A software-only decoder need never call get_format.
    let codec =
        ffmpeg_next::decoder::find(context.id()).ok_or_else(|| negotiation("no video decoder"))?;
    // SAFETY: libavcodec owns the static codec and config entries. Iteration
    // stops at the first null returned by avcodec_get_hw_config.
    let supported = unsafe {
        (0..)
            .map_while(|i| ffs::avcodec_get_hw_config(codec.as_ptr(), i).as_ref())
            .any(|config| config.pix_fmt == D3D11)
    };
    if !supported {
        return Err(negotiation("decoder has no D3D11VA configuration"));
    }
    let device = create_device(luid)?;
    // SAFETY: the unopened codec is exclusively borrowed and takes the sole
    // buffer reference, including on failed init. Its D3D11VA allocation
    // owns the header and hwctx. Transfer the COM reference exactly once.
    unsafe {
        let raw = context.as_mut_ptr();
        let buffer = ffs::av_hwdevice_ctx_alloc(ffs::AVHWDeviceType::AV_HWDEVICE_TYPE_D3D11VA);
        if buffer.is_null() {
            return Err(negotiation("cannot allocate D3D11VA device context"));
        }
        (*raw).hw_device_ctx = buffer;
        let hw = (*buffer).data.cast::<ffs::AVHWDeviceContext>();
        let d3d = (*hw).hwctx.cast::<DeviceContext>();
        (*d3d).device = device.into_raw();
        let status = ffs::av_hwdevice_ctx_init(buffer);
        if status < 0 {
            return Err(Error::av(
                Operation::Open,
                Kind::Negotiation,
                AvError::from(status),
            ));
        }
        (*raw).get_format = Some(get_format);
    }
    Ok(())
}

pub(super) struct Locked<'a> {
    pub(super) context: &'a ID3D11DeviceContext,
    hw: &'a DeviceContext,
    unlock: unsafe extern "C" fn(*mut c_void),
}

impl Drop for Locked<'_> {
    fn drop(&mut self) {
        // SAFETY: lock acquired this recursive mutex on the owner thread.
        // The frame still retains the pool and its parent through hw.
        unsafe { (self.unlock)(self.hw.lock_ctx) }
    }
}

fn missing() -> Error {
    Error::failed(
        Operation::Transfer,
        Kind::Surface,
        "incomplete D3D11 frame or device",
    )
}

impl DeviceContext {
    pub(super) fn lock(&self) -> Result<Locked<'_>, Error> {
        let lock = self.lock.ok_or_else(missing)?;
        let unlock = self.unlock.ok_or_else(missing)?;
        // SAFETY: av_hwdevice_ctx_init supplied the immediate context and
        // callback pair. The parent device owns them for this entire borrow.
        unsafe {
            let context =
                ID3D11DeviceContext::from_raw_borrowed(&self.device_context).ok_or_else(missing)?;
            lock(self.lock_ctx);
            Ok(Locked {
                context,
                hw: self,
                unlock,
            })
        }
    }
}

pub(super) struct Surface<'a> {
    pub(super) hw: &'a DeviceContext,
    pub(super) device: &'a ID3D11Device,
    pub(super) texture: &'a ID3D11Texture2D,
    pub(super) slice: u32,
}

pub(super) fn surface(frame: &Frame) -> Result<Surface<'_>, Error> {
    if frame.pixel_format() != Pixel::D3D11 {
        return Err(missing());
    }
    // SAFETY: AV_PIX_FMT_D3D11 fixes the two data slots to a texture
    // pointer and an intptr_t slice. The AVFrame buffer pins both. Its
    // frames context retains the parent device, which owns the borrowed
    // ID3D11Device and n8.1 hwctx. All borrows end with frame.
    unsafe {
        let raw = &*frame.video.as_ptr();
        let pool = raw.hw_frames_ctx.as_ref().ok_or_else(missing)?;
        let frames = pool
            .data
            .cast::<ffs::AVHWFramesContext>()
            .as_ref()
            .ok_or_else(missing)?;
        let parent = frames.device_ctx.as_ref().ok_or_else(missing)?;
        let hw = parent
            .hwctx
            .cast::<DeviceContext>()
            .as_ref()
            .ok_or_else(missing)?;
        let device = ID3D11Device::from_raw_borrowed(&hw.device).ok_or_else(missing)?;
        // Borrow the slot itself as a void pointer so the interface
        // reference shares the lifetime of the frame's fixed data array.
        let slot = std::ptr::from_ref(&raw.data[0]).cast::<*mut c_void>();
        let texture = ID3D11Texture2D::from_raw_borrowed(&*slot).ok_or_else(missing)?;
        let slice = u32::try_from(raw.data[1].addr()).map_err(|_| missing())?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        texture.GetDesc(&mut desc);
        if Pixel::from(frames.sw_format) != Pixel::NV12
            || desc.Format != DXGI_FORMAT_NV12
            || desc.MipLevels != 1
            || desc.SampleDesc.Count != 1
            || slice >= desc.ArraySize
            || desc.Width < frame.video.width()
            || desc.Height < frame.video.height()
        {
            return Err(Error::failed(
                Operation::Transfer,
                Kind::Surface,
                "invalid NV12 decoder slice",
            ));
        }
        Ok(Surface {
            hw,
            device,
            texture,
            slice,
        })
    }
}
