//! Producer-lifetime device and compiled pipelines, and one scene's targets.
use super::*;
use std::{
    cell::{Cell as Value, RefCell},
    rc::Rc,
    sync::OnceLock,
};
use weftcut_video::compositor::{Commands, Compositor, Pipeline, PlaneInput, StillEvent, Stills};
use wgpu::{Backends, Device, DeviceType};

#[cfg(windows)]
#[allow(unsafe_code)]
pub(crate) mod interop;
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
pub(crate) mod iosurface;

pub(crate) type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn backends() -> Backends {
    if cfg!(windows) {
        Backends::DX12
    } else {
        Backends::VULKAN | Backends::METAL
    }
}
fn instance() -> wgpu::Instance {
    // LANDMINE: On llvmpipe (Mesa 26.0.8, libvulkan 1.4.341) the Vulkan loader
    // crashes creating a debug-named object while another thread creates or drops
    // a separate instance. Guarded by two_producers_publish_on_independent_devices.
    static INSTANCE: OnceLock<wgpu::Instance> = OnceLock::new();
    INSTANCE
        .get_or_init(|| {
            let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
            desc.backends = backends();
            wgpu::Instance::new(desc)
        })
        .clone()
}
fn hardware(kind: DeviceType) -> bool {
    matches!(
        kind,
        DeviceType::DiscreteGpu | DeviceType::IntegratedGpu | DeviceType::VirtualGpu
    )
}

#[cfg(windows)]
pub(crate) fn preflight_inputs(
    slots: &[SlotDemand],
    device: DeviceType,
    bridge: impl FnOnce() -> Result<()>,
) -> std::result::Result<(), EndReason> {
    if slots.iter().any(|s| s.source_kind == SourceKind::D3d11)
        && (!hardware(device) || bridge().is_err())
    {
        return Err(EndReason::Refused(Refusal::Transport));
    }
    Ok(())
}

// Every scene on this device can switch between both outputs and all plane
// layouts. Require the kept compositor's complete texture contract once.
fn supports_compositor(adapter: &wgpu::Adapter) -> bool {
    use wgpu::{TextureFormat as F, TextureFormatFeatureFlags as Flags, TextureUsages as U};
    let upload = U::TEXTURE_BINDING | U::COPY_DST;
    let canvas = upload | U::COPY_SRC | U::RENDER_ATTACHMENT;
    let working = adapter.get_texture_format_features(weftcut_video::compositor::WORKING_FORMAT);
    let rgba = adapter.get_texture_format_features(F::Rgba8Unorm);
    working.allowed_usages.contains(canvas)
        && working.flags.contains(Flags::BLENDABLE | Flags::FILTERABLE)
        && rgba.allowed_usages.contains(canvas)
        && rgba.flags.contains(Flags::FILTERABLE)
        && [F::R8Uint, F::Rg8Uint, F::R16Uint, F::Rgba16Uint]
            .into_iter()
            .all(|format| {
                adapter
                    .get_texture_format_features(format)
                    .allowed_usages
                    .contains(upload)
            })
}

fn device(
    instance: &wgpu::Instance,
    policy: AdapterPolicy,
    immediate_bytes: u32,
) -> std::result::Result<(Device, wgpu::Queue), EndReason> {
    // LANDMINE: One device creation at a time per process. On Direct3D 12 (NVIDIA
    // 32.0.16.1060) producers creating devices on several threads deadlock inside
    // the driver against producers submitting to and releasing theirs. Guarded by
    // device_creation_never_overlaps.
    static CREATION: Mutex<()> = Mutex::new(());
    let _one = lock(&CREATION);
    #[cfg(test)]
    let _entered = creating::enter();
    let mut adapters = pollster::block_on(instance.enumerate_adapters(backends()));
    adapters.sort_by_key(|a| !hardware(a.get_info().device_type));
    for adapter in adapters {
        if policy == AdapterPolicy::RequireHardware && !hardware(adapter.get_info().device_type) {
            continue;
        }
        if !supports_compositor(&adapter) {
            continue;
        }
        let limits = adapter.limits();
        // Request the adapter's canvas and staging limits up front. A later scene
        // may need either even if the first scene fits the portable defaults.
        let required_limits = wgpu::Limits {
            max_buffer_size: limits.max_buffer_size,
            max_immediate_size: immediate_bytes,
            ..wgpu::Limits::default().using_resolution(limits)
        };
        if let Ok(pair) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            required_limits,
            required_features: if immediate_bytes == 0 {
                wgpu::Features::empty()
            } else {
                wgpu::Features::IMMEDIATES
            },
            ..Default::default()
        })) {
            return Ok(pair);
        }
    }
    Err(EndReason::Refused(Refusal::Adapter))
}

#[cfg(test)]
pub(crate) fn test_device(immediate_bytes: u32) -> (Device, wgpu::Queue) {
    device(&instance(), AdapterPolicy::AllowSoftware, immediate_bytes).unwrap()
}

pub(crate) struct Graphics {
    #[cfg(test)]
    pub instance: wgpu::Instance,
    device: Device,
    queue: wgpu::Queue,
    pipelines: RefCell<Vec<Pipeline>>,
    lost: Arc<OnceLock<DeviceFailure>>,
    errors: Arc<Mutex<Option<RenderFailure>>>,
    #[cfg(windows)]
    pub luid: String,
    #[cfg(windows)]
    pub bridge: std::cell::OnceCell<interop::Bridge>,
}
impl Graphics {
    pub fn new(
        policy: AdapterPolicy,
        bell: &Arc<wake::Bell>,
    ) -> std::result::Result<Self, EndReason> {
        let instance = instance();
        let (device, queue) = device(&instance, policy, weftcut_video::compositor::LAYER_BYTES)?;
        let lost = Arc::new(OnceLock::new());
        // wgpu's default uncaptured-error handler panics. Driver errors may
        // arrive outside the operation that submitted the failing work.
        let errors = Arc::new(Mutex::new(None));
        let pending = errors.clone();
        let notify = bell.clone();
        device.on_uncaptured_error(Arc::new(move |error: wgpu::Error| {
            lock(&pending).get_or_insert_with(|| RenderFailure(error.to_string()));
            notify.signal();
        }));
        let failure = lost.clone();
        let notify = bell.clone();
        device.set_device_lost_callback(move |reason, message| {
            let _ = failure.set(DeviceFailure(format!("{reason:?}: {message}")));
            notify.signal();
        });
        Ok(Self {
            #[cfg(windows)]
            luid: interop::luid(&device).map_err(|_| EndReason::Refused(Refusal::Adapter))?,
            #[cfg(windows)]
            bridge: Default::default(),
            #[cfg(test)]
            instance,
            device,
            queue,
            pipelines: Default::default(),
            lost,
            errors,
        })
    }
    pub fn check(&self) -> std::result::Result<(), EndReason> {
        match self.lost.get() {
            Some(e) => Err(EndReason::DeviceLost(e.clone())),
            None => lock(&self.errors)
                .take()
                .map_or(Ok(()), |e| Err(EndReason::Render(e))),
        }
    }
    pub fn render<T>(&self, r: Result<T>) -> std::result::Result<T, EndReason> {
        self.check()?;
        r.map_err(
            |e| match e.downcast::<weftcut_video::compositor::StillFailure>() {
                Ok(reason) => EndReason::Refused(Refusal::Still(*reason)),
                Err(e) => EndReason::Render(RenderFailure(e.to_string())),
            },
        )
    }
    pub fn preflight(&self, stage: &Stage, plan: &Plan) -> std::result::Result<(), EndReason> {
        self.check()?;
        if stage.adapter == AdapterPolicy::RequireHardware
            && !hardware(self.device.adapter_info().device_type)
        {
            return Err(EndReason::Refused(Refusal::Adapter));
        }
        let limits = self.device.limits();
        let snapshot = &stage.snapshot;
        let sizes = std::iter::once(snapshot.size())
            .chain(
                snapshot
                    .resources()
                    .iter()
                    .map(weftcut_video::Resource::size),
            )
            .chain(snapshot.pictures().values().map(|p| p.extent))
            .chain(
                snapshot
                    .clips()
                    .iter()
                    .map(|c| (c.source.width, c.source.height)),
            );
        if sizes
            .into_iter()
            .any(|(w, h)| w.min(h) == 0 || w.max(h) > limits.max_texture_dimension_2d)
        {
            return Err(StageError::Extent.into());
        }
        let bpp = match stage.output {
            OutputFormat::Working => weftcut_video::WORKING_BYTES,
            OutputFormat::Rgba8 => weftcut_video::RGBA8_BYTES,
        };
        let bytes = plan::readback(
            snapshot.size(),
            u32::try_from(bpp).map_err(|_| StageError::Overflow)?,
        )?;
        if bytes > limits.max_buffer_size || isize::try_from(bytes).is_err() {
            return Err(StageError::Extent.into());
        }
        #[cfg(not(windows))]
        let _ = plan;
        #[cfg(windows)]
        preflight_inputs(&plan.slots, self.device.adapter_info().device_type, || {
            self.shared_bridge().map(|_| ())
        })?;
        Ok(())
    }
    #[cfg(windows)]
    pub fn shared_bridge(&self) -> Result<&interop::Bridge> {
        if self.bridge.get().is_none() {
            let bridge = interop::Bridge::new(&self.device, &self.queue)?;
            let _ = self.bridge.set(bridge);
        }
        self.bridge
            .get()
            .ok_or_else(|| "shared bridge unavailable".into())
    }
    #[cfg(test)]
    pub fn configure(
        self: &Rc<Self>,
        stage: &Stage,
        clock: Clock,
    ) -> std::result::Result<Surface, EndReason> {
        self.configure_scene(stage, clock, Stills::default(), || false, |_| {})?
            .ok_or(EndReason::Internal(InternalFailure::State))
    }
    pub fn configure_scene(
        self: &Rc<Self>,
        stage: &Stage,
        clock: Clock,
        previous: Stills,
        cancelled: impl Fn() -> bool,
        progress: impl FnMut(StillEvent),
    ) -> std::result::Result<Option<Surface>, EndReason> {
        let cached = self
            .pipelines
            .borrow()
            .iter()
            .find(|p| p.output() == stage.output)
            .cloned();
        let Some(gpu) = self.render(Compositor::new(
            (&self.device, &self.queue),
            stage.output,
            cached,
            &stage.snapshot,
            previous,
            cancelled,
            progress,
        ))?
        else {
            return Ok(None);
        };
        Ok(Some(Surface {
            gpu,
            graphics: self.clone(),
            clock,
            gpu_timeout_ms: stage.policy.gpu_timeout_ms,
            waits: Default::default(),
            readback: Value::new(None),
            uploads: Value::new(None),
        }))
    }
}

pub(crate) struct Surface {
    pub gpu: Compositor,
    uploads: Value<Option<Commands>>,
    pub graphics: Rc<Graphics>,
    pub clock: Clock,
    pub gpu_timeout_ms: u32,
    pub waits: Value<DecoderCounters>,
    pub readback: Value<Option<wgpu::Buffer>>,
}
impl Surface {
    // A draw takes the pending conversions. Any draw error ends this scene,
    // so a dropped batch can never leave an import in use without its pixels.
    pub fn commands(&self) -> Commands {
        self.uploads.take().unwrap_or_else(|| self.gpu.commands())
    }

    pub fn upload(&self, input: &PlaneInput, data: &[u8]) -> std::result::Result<(), EndReason> {
        let mut commands = self.commands();
        self.graphics
            .render(self.gpu.upload(&mut commands, input, data))?;
        self.uploads.set(Some(commands));
        Ok(())
    }

    // An interrupted draw can leave a valid import behind. Commit that
    // conversion before the next poll may reuse or overwrite its planes.
    pub fn submit_uploads(&self) -> std::result::Result<(), EndReason> {
        if let Some(commands) = self.uploads.take() {
            self.graphics.render(commands.submit())?;
        }
        Ok(())
    }

    #[cfg(any(windows, test))]
    pub fn wait_for_mutex<T>(&self, acquire: impl FnOnce() -> T) -> T {
        let start = self.clock.now_us();
        let result = acquire();
        let mut totals = self.waits.get();
        add(
            &mut totals.mutex_wait_total_us,
            self.clock.now_us().saturating_sub(start),
            &mut totals.overflow,
        );
        self.waits.set(totals);
        result
    }

    pub fn flush(&self, c: &mut DecoderCounters) {
        let w = self.waits.take();
        c.overflow |= w.overflow;
        add(
            &mut c.readback_wait_total_us,
            w.readback_wait_total_us,
            &mut c.overflow,
        );
        add(
            &mut c.mutex_wait_total_us,
            w.mutex_wait_total_us,
            &mut c.overflow,
        );
    }
}
impl Drop for Surface {
    fn drop(&mut self) {
        // The compositor learns plane conversions as sources open. Save the
        // enriched pipeline after the last binding, before releasing the targets.
        let mut cache = self.graphics.pipelines.borrow_mut();
        cache.retain(|p| p.output() != self.gpu.output());
        cache.push(self.gpu.pipeline());
    }
}

#[cfg(test)]
pub(crate) mod creating {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    static NOW: AtomicUsize = AtomicUsize::new(0);
    static OVERLAPPED: AtomicBool = AtomicBool::new(false);

    pub struct Entered;
    pub fn enter() -> Entered {
        if NOW.fetch_add(1, Ordering::SeqCst) != 0 {
            OVERLAPPED.store(true, Ordering::SeqCst);
        }
        Entered
    }
    impl Drop for Entered {
        fn drop(&mut self) {
            NOW.fetch_sub(1, Ordering::SeqCst);
        }
    }
    pub fn overlapped() -> bool {
        OVERLAPPED.load(Ordering::SeqCst)
    }
}
