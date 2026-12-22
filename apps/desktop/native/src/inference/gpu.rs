//! Whether this machine has GPU memory that is not system RAM. A local model
//! whose weights sit there takes far less system RAM than its files' size; on
//! integrated graphics and Apple Silicon the same weights are system RAM.

/// GPU memory apart from system RAM, as far as this machine shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))] // each OS's probe builds only the variants it can tell apart.
pub enum DedicatedGpu {
    /// No GPU with memory of its own, or none that could be read.
    None,
    /// The largest such memory on one adapter, in MiB.
    Sized(u64),
    /// A discrete GPU whose memory size cannot be read here.
    Unsized,
}

impl DedicatedGpu {
    /// Whether a model needing `mib` of device memory stays out of system RAM.
    pub fn holds(self, mib: u64) -> bool {
        match self {
            Self::None => false,
            Self::Sized(have) => have >= mib,
            Self::Unsized => true,
        }
    }

    /// Windows always sizes the adapter: WDDM lets a model too large for the
    /// card spill into shared system memory instead of failing.
    #[cfg(windows)]
    pub fn probe() -> Self {
        use windows::Win32::Graphics::Dxgi::{
            CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
        };
        let mut largest = 0usize;
        // SAFETY: plain COM calls on interfaces this function owns.
        unsafe {
            let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
                return Self::None;
            };
            let mut index = 0;
            while let Ok(adapter) = factory.EnumAdapters1(index) {
                index += 1;
                let Ok(desc) = adapter.GetDesc1() else {
                    continue;
                };
                if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0 {
                    largest = largest.max(desc.DedicatedVideoMemory);
                }
            }
        }
        // An integrated adapter reports a small carve-out here; `holds`
        // compares it with the model, so it needs no special case.
        match largest as u64 >> 20 {
            0 => Self::None,
            mib => Self::Sized(mib),
        }
    }

    #[cfg(target_os = "linux")]
    pub fn probe() -> Self {
        linux_pci(std::path::Path::new("/sys/bus/pci/devices"))
    }

    /// Apple Silicon and Intel Macs' integrated graphics share system memory.
    #[cfg(target_os = "macos")]
    pub fn probe() -> Self {
        Self::None
    }
}

/// The display adapters under a sysfs PCI directory.
///
/// amdgpu reports its memory. The NVIDIA driver reports it only through NVML,
/// which the app loads solely in its diagnostic utility process, so an NVIDIA
/// card is [`DedicatedGpu::Unsized`]: a model too large for it fails to
/// allocate (a Linux driver does not spill into system memory) and the run
/// retries on CPU under the CPU charge. Other drivers count as shared memory.
#[cfg(any(target_os = "linux", all(test, unix)))]
fn linux_pci(devices: &std::path::Path) -> DedicatedGpu {
    let mut found = DedicatedGpu::None;
    let Ok(entries) = std::fs::read_dir(devices) else {
        return found;
    };
    for dir in entries.flatten().map(|entry| entry.path()) {
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).ok();
        let display = read("class")
            .and_then(|class| u32::from_str_radix(class.trim().trim_start_matches("0x"), 16).ok())
            .is_some_and(|class| class >> 16 == 3);
        if !display {
            continue;
        }
        let driver = std::fs::read_link(dir.join("driver")).ok();
        match driver
            .as_deref()
            .and_then(|path| path.file_name())
            .and_then(|name| name.to_str())
        {
            Some("nvidia") => return DedicatedGpu::Unsized,
            Some("amdgpu") => {
                let mib = read("mem_info_vram_total")
                    .and_then(|bytes| bytes.trim().parse::<u64>().ok())
                    .map_or(0, |bytes| bytes >> 20);
                if mib > 0 && !matches!(found, DedicatedGpu::Sized(have) if have >= mib) {
                    found = DedicatedGpu::Sized(mib);
                }
            }
            _ => {}
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_model_stays_out_of_ram_only_on_a_gpu_that_can_hold_it() {
        assert!(!DedicatedGpu::None.holds(1));
        assert!(DedicatedGpu::Sized(8192).holds(8192));
        assert!(!DedicatedGpu::Sized(512).holds(8192));
        assert!(DedicatedGpu::Unsized.holds(u64::MAX));
    }

    /// A sysfs PCI function: its class, bound driver and amdgpu memory file.
    #[cfg(unix)]
    fn pci(
        root: &std::path::Path,
        address: &str,
        class: &str,
        driver: Option<&str>,
        vram: Option<u64>,
    ) {
        let dir = root.join(address);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("class"), format!("{class}\n")).unwrap();
        if let Some(driver) = driver {
            std::os::unix::fs::symlink(
                format!("../../bus/pci/drivers/{driver}"),
                dir.join("driver"),
            )
            .unwrap();
        }
        if let Some(vram) = vram {
            std::fs::write(dir.join("mem_info_vram_total"), format!("{vram}\n")).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn linux_reads_dedicated_memory_from_the_display_adapters() {
        let root = tempfile::tempdir().unwrap();
        let none = || linux_pci(root.path());
        assert_eq!(none(), DedicatedGpu::None);
        // Integrated graphics on another driver, and a non-display device that
        // happens to carry the memory file.
        pci(root.path(), "0000:00:02.0", "0x030000", Some("i915"), None);
        pci(
            root.path(),
            "0000:00:1f.3",
            "0x040300",
            Some("amdgpu"),
            Some(8 << 30),
        );
        assert_eq!(none(), DedicatedGpu::None);
        // An APU's carve-out, then a discrete card: the largest is reported.
        pci(
            root.path(),
            "0000:05:00.0",
            "0x030000",
            Some("amdgpu"),
            Some(512 << 20),
        );
        assert_eq!(linux_pci(root.path()), DedicatedGpu::Sized(512));
        pci(
            root.path(),
            "0000:03:00.0",
            "0x030000",
            Some("amdgpu"),
            Some(16 << 30),
        );
        assert_eq!(linux_pci(root.path()), DedicatedGpu::Sized(16384));
        pci(
            root.path(),
            "0000:01:00.0",
            "0x030200",
            Some("nvidia"),
            None,
        );
        assert_eq!(linux_pci(root.path()), DedicatedGpu::Unsized);
    }
}
