//! D3D11VA device selection and codec attachment.

use super::{ffs, AvError, Error, Kind, Operation};
use std::ffi::c_void;
use windows::core::Interface;
use windows::Win32::{
    Foundation::HMODULE,
    Graphics::{
        Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
        Direct3D11::{
            D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
        },
        Dxgi::{
            CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND,
        },
    },
};

// Prefix of AVD3D11VADeviceContext in FFmpeg n8.1 libavutil/hwcontext_d3d11va.h.
// libavutil owns the allocation and releases the interface on teardown.
#[repr(C)]
pub(super) struct DeviceContext {
    pub(super) device: *mut c_void,
}

fn negotiation(detail: impl ToString) -> Error {
    Error::failed(Operation::Open, Kind::Negotiation, detail.to_string())
}

fn create_device(luid: &str) -> Result<ID3D11Device, Error> {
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
