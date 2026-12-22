//! Fixed-size prefix validation is the only constructor of body read lengths.

use super::*;
use std::io::{self, Read, Write};

/// Byte ceilings for each record, excluding the fixed prefix.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    /// UTF-8 JSON header.
    pub max_header_bytes: u32,
    /// Binary payload, additionally subject to exact picture admission.
    pub max_payload_bytes: U,
}

/// Version carried by each prefix.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Version {
    /// Must agree at handshake.
    pub major: u16,
    /// Lower supported minor after handshake.
    pub minor: u16,
}
impl Version {
    /// Initial private wire.
    pub const V1: Self = Self { major: 1, minor: 0 };
}

/// Record failure. A clean boundary EOF is returned separately.
#[derive(Debug)]
pub enum ReadError {
    /// EOF within a prefix, header or payload.
    Truncated,
    /// Stream or local allocation failure.
    Io(io::Error),
    /// Invalid peer input.
    Protocol(Violation),
}
impl From<Violation> for ReadError {
    fn from(v: Violation) -> Self {
        Self::Protocol(v)
    }
}
impl From<io::Error> for ReadError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

fn fill(r: &mut impl Read, mut bytes: &mut [u8]) -> Result<bool, ReadError> {
    let mut started = false;
    while !bytes.is_empty() {
        match r.read(bytes) {
            Ok(0) if !started => return Ok(false),
            Ok(0) => return Err(ReadError::Truncated),
            Ok(n) => {
                started = true;
                bytes = bytes.get_mut(n..).ok_or(Violation::Limit)?;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(true)
}

fn body(r: &mut impl Read, bytes: &mut Vec<u8>, n: usize) -> Result<(), ReadError> {
    bytes.clear();
    bytes
        .try_reserve_exact(n)
        .map_err(|_| io::Error::from(io::ErrorKind::OutOfMemory))?;
    bytes.resize(n, 0);
    if !fill(r, bytes)? {
        return Err(ReadError::Truncated);
    }
    Ok(())
}

pub(super) struct Prefix {
    pub version: Version,
    pub kind: Kind,
    header_len: usize,
    payload_len: usize,
}

impl Prefix {
    pub fn checked(
        version: Version,
        kind: Kind,
        header_len: usize,
        payload_len: usize,
        limits: Limits,
        admitted: Option<u64>,
    ) -> Result<Self, Violation> {
        if version.major != Version::V1.major {
            return Err(Violation::Version);
        }
        let header = u32::try_from(header_len).map_err(|_| Violation::Limit)?;
        let payload = u64::try_from(payload_len).map_err(|_| Violation::Limit)?;
        if header > limits.max_header_bytes
            || payload > limits.max_payload_bytes.0
            || isize::try_from(header_len).is_err()
            || isize::try_from(payload_len).is_err()
        {
            return Err(Violation::Limit);
        }
        let expected = if kind == Kind::Picture {
            admitted
        } else {
            Some(0)
        };
        if expected != Some(payload) {
            return Err(Violation::Payload);
        }
        Ok(Self {
            version,
            kind,
            header_len,
            payload_len,
        })
    }

    pub fn read(
        r: &mut impl Read,
        limits: Limits,
        admitted: Option<u64>,
    ) -> Result<Option<Self>, ReadError> {
        let mut bytes = [0; 24];
        if !fill(r, &mut bytes)? {
            return Ok(None);
        }
        fn take<const N: usize>(bytes: &mut &[u8]) -> io::Result<[u8; N]> {
            let mut field = [0; N];
            bytes.read_exact(&mut field)?;
            Ok(field)
        }
        let bytes = &mut bytes.as_slice();
        if take::<4>(bytes)? != *b"WCVP" {
            return Err(Violation::Magic.into());
        }
        let version = Version {
            major: u16::from_le_bytes(take(bytes)?),
            minor: u16::from_le_bytes(take(bytes)?),
        };
        let kind = Kind::try_from(u16::from_le_bytes(take(bytes)?))?;
        if u16::from_le_bytes(take(bytes)?) != 0 {
            return Err(Violation::Flags.into());
        }
        let header = u32::from_le_bytes(take(bytes)?);
        let payload = u64::from_le_bytes(take(bytes)?);
        Ok(Some(Self::checked(
            version,
            kind,
            usize::try_from(header).map_err(|_| Violation::Limit)?,
            usize::try_from(payload).map_err(|_| Violation::Limit)?,
            limits,
            admitted,
        )?))
    }

    pub fn header(&self, r: &mut impl Read, buf: &mut Vec<u8>) -> Result<(), ReadError> {
        body(r, buf, self.header_len)
    }
    pub fn payload(&self, r: &mut impl Read) -> Result<Vec<u8>, ReadError> {
        let mut bytes = Vec::new();
        body(r, &mut bytes, self.payload_len)?;
        Ok(bytes)
    }

    pub fn write(&self, w: &mut impl Write, header: &[u8], payload: &[u8]) -> io::Result<()> {
        let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
        let h = u32::try_from(self.header_len).map_err(|_| invalid())?;
        let p = u64::try_from(self.payload_len).map_err(|_| invalid())?;
        w.write_all(b"WCVP")?;
        w.write_all(&self.version.major.to_le_bytes())?;
        w.write_all(&self.version.minor.to_le_bytes())?;
        w.write_all(&self.kind.code().to_le_bytes())?;
        w.write_all(&[0, 0])?;
        w.write_all(&h.to_le_bytes())?;
        w.write_all(&p.to_le_bytes())?;
        w.write_all(header)?;
        w.write_all(payload)
    }
}
