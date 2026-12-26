//! File identity, revision handover and still decoding.
use super::{check_size, Device, Resource, Result, Snapshot, Texture};
use std::{
    collections::HashMap,
    io::{BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::SystemTime,
};

/// Converted pictures that can move to one replacement scene on this device.
/// Drop this value on park or if the replacement never opens.
#[derive(Default)]
pub struct Stills {
    device: Option<Device>,
    images: HashMap<FileIdentity, Texture>,
    pub(super) pictures: HashMap<crate::PictureId, super::Sample>,
}

/// A distinct source was decoded or its resident texture survived a revision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StillEvent {
    /// The source yielded new pixels.
    Decoded,
    /// The preceding scene supplied the converted texture.
    Reused,
}

// Read before decoding so a replacement racing an open cannot stamp old
// pixels with the new file's identity.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct FileIdentity {
    path: PathBuf,
    size: (u32, u32),
    length: u64,
    modified: SystemTime,
    #[cfg(unix)]
    file: (u64, u64, i64, i64),
    #[cfg(windows)]
    created: u64,
}

type FileResult<T> = std::result::Result<T, StillError>;

impl FileIdentity {
    fn read(path: &Path, size: (u32, u32)) -> FileResult<Self> {
        let metadata = std::fs::metadata(path)?;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        #[cfg(windows)]
        use std::os::windows::fs::MetadataExt;
        Ok(Self {
            path: path.to_owned(),
            size,
            length: metadata.len(),
            modified: metadata.modified()?,
            #[cfg(unix)]
            file: (
                metadata.dev(),
                metadata.ino(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            ),
            #[cfg(windows)]
            created: metadata.creation_time(),
        })
    }

    fn decode(&self) -> FileResult<image::DynamicImage> {
        use image::{DynamicImage, ImageDecoder, ImageFormat};
        let mut file = BufReader::new(std::fs::File::open(&self.path)?);
        let signature = read::<8>(&mut file)?;
        let format = if &signature == b"\x89PNG\r\n\x1a\n" {
            png(&mut file)?;
            ImageFormat::Png
        } else if signature.starts_with(&[0xff, 0xd8]) {
            file.seek(SeekFrom::Start(2))?;
            jpeg(&mut file)?;
            ImageFormat::Jpeg
        } else {
            return Err(StillError::Format);
        };
        file.rewind()?;
        let decoder = image::ImageReader::with_format(file, format).into_decoder()?;
        if decoder.dimensions() != self.size {
            return Err(StillError::Extent);
        }
        let pixels = DynamicImage::from_decoder(decoder)?;
        match pixels.color() {
            image::ColorType::L8
            | image::ColorType::La8
            | image::ColorType::Rgb8
            | image::ColorType::Rgba8 => Ok(DynamicImage::ImageRgba8(pixels.into_rgba8())),
            image::ColorType::L16
            | image::ColorType::La16
            | image::ColorType::Rgb16
            | image::ColorType::Rgba16 => Ok(DynamicImage::ImageRgba16(pixels.into_rgba16())),
            _ => Err(StillError::Precision),
        }
    }
}

/// A still could not be read or accepted. The path is the scene's original
/// path, shared by any media keys that refer to that file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StillFailure {
    /// Source path as supplied to the planner.
    pub path: PathBuf,
    /// Reason the file could not produce a supported picture.
    pub reason: StillError,
}

impl std::fmt::Display for StillFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.path.display(), self.reason)
    }
}
impl std::error::Error for StillFailure {}

/// Why a still source could not supply a picture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StillError {
    /// File metadata, open or read failure.
    Io(std::io::ErrorKind),
    /// The encoded image was incomplete or corrupt.
    Decode,
    /// Only static PNG and JPEG are supported.
    Format,
    /// The file's dimensions differ from the scene.
    Extent,
    /// Colour declarations cannot establish straight sRGB.
    Colour,
    /// Sample precision cannot be carried through upload.
    Precision,
}
impl std::fmt::Display for StillError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "unsupported still: {self:?}")
    }
}
impl std::error::Error for StillError {}

impl From<std::io::Error> for StillError {
    fn from(error: std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::UnexpectedEof => Self::Decode,
            kind => Self::Io(kind),
        }
    }
}

impl From<image::ImageError> for StillError {
    fn from(error: image::ImageError) -> Self {
        match error {
            image::ImageError::IoError(e) => e.into(),
            _ => Self::Decode,
        }
    }
}

fn read<const N: usize>(file: &mut impl Read) -> std::io::Result<[u8; N]> {
    let mut bytes = [0; N];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

// The image decoder can discard declarations, including cICP and malformed
// profiles. Inspect the container on the same handle before decoding pixels.
fn png(file: &mut (impl Read + Seek)) -> FileResult<()> {
    loop {
        let size = u32::from_be_bytes(read(file)?);
        let kind = read::<4>(file)?;
        match &kind {
            b"IEND" => return Ok(()),
            b"acTL" => return Err(StillError::Format),
            b"iCCP" | b"eXIf" | b"mDCV" | b"cLLI" => return Err(StillError::Colour),
            b"gAMA" | b"cHRM" | b"cICP" | b"sRGB" => {
                let valid = match (&kind, size) {
                    (b"gAMA", 4) => u32::from_be_bytes(read(file)?) == 45455,
                    (b"cHRM", 32) => {
                        let mut xy = [0u32; 8];
                        for coord in &mut xy {
                            *coord = u32::from_be_bytes(read(file)?);
                        }
                        xy == [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]
                    }
                    (b"cICP", 4) => read::<4>(file)? == [1, 13, 0, 1],
                    (b"sRGB", 1) => {
                        // Rendering intent does not change the declared sRGB encoding.
                        read::<1>(file)?;
                        true
                    }
                    _ => false,
                };
                if !valid {
                    return Err(StillError::Colour);
                }
            }
            _ => {
                file.seek(SeekFrom::Current(i64::from(size)))?;
            }
        }
        file.seek(SeekFrom::Current(4))?;
    }
}

fn jpeg(file: &mut (impl Read + Seek)) -> FileResult<()> {
    loop {
        let byte = |f: &mut _| read::<1>(f).map(u8::from_be_bytes);
        if byte(file)? != 0xff {
            return Err(StillError::Format);
        }
        let mut marker = byte(file)?;
        while marker == 0xff {
            marker = byte(file)?;
        }
        match marker {
            0xda => return Ok(()),
            0xe1..=0xed | 0xef => return Err(StillError::Colour),
            0xd0..=0xd9 | 0 => return Err(StillError::Format),
            _ => {}
        }
        let len = u16::from_be_bytes(read(file)?);
        let mut skip = len.checked_sub(2).ok_or(StillError::Format)?;
        // All JPEG SOF markers, including differential and arithmetic frames.
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            let [precision, _, _, _, _, channels] = read(file)?;
            if precision != 8 {
                return Err(StillError::Precision);
            }
            if !matches!(channels, 1 | 3) {
                return Err(StillError::Colour);
            }
            skip = skip.checked_sub(6).ok_or(StillError::Format)?;
        }
        file.seek(SeekFrom::Current(i64::from(skip)))?;
    }
}

// Validate every file before creating GPU resources so refusal leaves no
// partial scene. Each distinct still needs its own upload allowance while
// decoded pixels wait for the remaining files.
pub(super) struct Prepared {
    pub images: Stills,
    pub sources: Vec<Option<FileIdentity>>,
    pub decoded: HashMap<FileIdentity, image::DynamicImage>,
}

impl Stills {
    /// Converted textures shared by placements of the same file.
    pub fn images(&self) -> impl Iterator<Item = &Texture> {
        self.images.values()
    }

    /// Resident host pictures, including textures in transit between scenes.
    pub fn pictures(&self) -> &HashMap<crate::PictureId, super::Sample> {
        &self.pictures
    }

    /// Discard pictures outside the receiving scene's window before handover.
    pub fn retain_pictures(&mut self, keep: impl Fn(crate::PictureId, (u32, u32)) -> bool) {
        self.pictures.retain(|&key, sample| {
            let texture = sample.texture();
            keep(key, (texture.width(), texture.height()))
        });
    }

    pub(super) fn prepare(
        mut self,
        device: &Device,
        snapshot: &Snapshot,
        cancelled: &impl Fn() -> bool,
        mut progress: impl FnMut(StillEvent),
    ) -> Result<Option<Prepared>> {
        if self.device.as_ref().is_some_and(|old| old != device) {
            self.images.clear();
            self.pictures.clear();
        }
        let mut images = Self {
            device: Some(device.clone()),
            images: HashMap::new(),
            pictures: std::mem::take(&mut self.pictures),
        };
        let mut sources = Vec::with_capacity(snapshot.resources().len());
        let mut pending = Vec::new();
        for resource in snapshot.resources() {
            if cancelled() {
                return Ok(None);
            }
            let (w, h) = resource.size();
            check_size(device, w, h)?;
            let id = match resource {
                Resource::Image(size, path) => {
                    FileIdentity::read(path, *size).map_err(|reason| StillFailure {
                        path: path.clone(),
                        reason,
                    })?
                }
                Resource::Target(_) | Resource::White => {
                    sources.push(None);
                    continue;
                }
            };
            if let Some(texture) = self.images.remove(&id) {
                images.images.insert(id.clone(), texture);
                progress(StillEvent::Reused);
            } else {
                pending.push(id.clone());
            }
            sources.push(Some(id));
        }
        drop(self);
        let mut decoded = HashMap::new();
        for id in pending {
            if cancelled() {
                return Ok(None);
            }
            let pixels = id.decode().map_err(|reason| StillFailure {
                path: id.path.clone(),
                reason,
            })?;
            progress(StillEvent::Decoded);
            decoded.insert(id, pixels);
        }
        Ok(Some(Prepared {
            images,
            sources,
            decoded,
        }))
    }
    pub(super) fn get(&self, id: &FileIdentity) -> Option<&Texture> {
        self.images.get(id)
    }
    pub(super) fn insert(&mut self, id: FileIdentity, texture: Texture) {
        self.images.insert(id, texture);
    }
}
