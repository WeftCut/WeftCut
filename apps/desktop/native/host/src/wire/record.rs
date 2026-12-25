//! One record, with no stream state.
use super::*;
use std::io::{self, Read, Write};

/// WCVP then major, minor, kind, zero flags (each u16 LE), header
/// length (u32 LE), payload length (u64 LE), UTF-8 JSON object, raw
/// bytes. The [Kind] table's fields and common members share one object.
/// No terminator, duplicate members, extra fields or implicit defaults.
/// Project is an opaque JSON object for the adapter. Its members follow
/// the project schema. All wire u16/u32 fields are JSON integers.
/// Use [U] or [I] for every 64-bit field, including frame indices,
/// counters, timestamps, handles and identities. Lengths in the binary
/// prefix always use their native unsigned widths. The JSON reader's
/// nesting limit also applies to the embedded project.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    /// Matches the offer or acknowledgement during negotiation.
    pub version: Version,
    /// Launched process identity.
    pub worker: U,
    /// Absent on Hello and HelloAck only.
    pub serial: Option<U>,
    /// Highest peer serial applied on acceptance. Absent only during handshake.
    pub seen: Option<U>,
    /// Kind-specific fields.
    pub message: Message,
    /// Empty except on Supply and byte Picture.
    pub payload: Vec<u8>,
}

/// Protocol validation completes before the first write.
#[derive(Debug)]
pub enum WriteError {
    /// No bytes written.
    Invalid(Violation),
    /// Abandon this stream, even on a partial record.
    Io(io::Error),
}

pub(crate) struct Header {
    bytes: Vec<u8>,
}

pub(crate) struct Body(Vec<u8>);

impl Body {
    pub(crate) fn finish(
        self,
        r: &Record,
        limits: Limits,
        admitted: Option<u64>,
    ) -> Result<Header, Violation> {
        r.validate(admitted)?;
        let mut bytes = self.0;
        write!(bytes, r#","worker":"{}""#, r.worker.0).map_err(|_| Violation::Json)?;
        if let (Some(serial), Some(seen)) = (r.serial, r.seen) {
            write!(bytes, r#","serial":"{}","seen":"{}""#, serial.0, seen.0)
                .map_err(|_| Violation::Json)?;
        }
        bytes.push(b'}');
        let header_len = bytes
            .len()
            .checked_sub(Prefix::LEN)
            .ok_or(Violation::Limit)?;
        let prefix = Prefix::checked(
            r.version,
            r.message.kind(),
            header_len,
            r.payload.len(),
            limits,
            admitted,
        )?;
        if prefix.supply_error(u64::MAX).is_some() {
            return Err(Violation::Limit);
        }
        prefix.encode(&mut bytes).map_err(|_| Violation::Limit)?;
        Ok(Header { bytes })
    }
}

impl Header {
    // Serialize the variable-sized body before taking the acceptance lock.
    // Only the common decimal fields depend on intervening transitions.
    pub(crate) fn prepare(message: &Message) -> Result<Body, Violation> {
        let value = message.encode()?;
        let mut bytes = vec![0; Prefix::LEN];
        serde_json::to_writer(&mut bytes, &value).map_err(|_| Violation::Json)?;
        if matches!(message, Message::Stage(_))
            && json::parse(bytes.get(Prefix::LEN..).ok_or(Violation::Limit)?)? != value
        {
            return Err(Violation::Json);
        }
        if bytes.pop() != Some(b'}') || bytes.len() == Prefix::LEN + 1 {
            return Err(Violation::Json);
        }
        let digits = u64::MAX.ilog10() + 1;
        bytes.reserve(
            r#","worker":"","serial":"","seen":""}"#.len()
                + 3 * usize::try_from(digits).map_err(|_| Violation::Limit)?,
        );
        Ok(Body(bytes))
    }

    pub(crate) fn write(&self, w: &mut impl Write, payload: &[u8]) -> io::Result<()> {
        w.write_all(&self.bytes)?;
        w.write_all(payload)
    }
}

impl Record {
    pub(super) fn validate(&self, admitted: Option<u64>) -> Result<(), Violation> {
        let handshake = match &self.message {
            Message::Hello(h) => Some((h.major, h.minor)),
            Message::HelloAck(h) => Some((h.major, h.minor)),
            Message::Picture(p) => {
                match (&p.delivery, admitted) {
                    (Delivery::SharedD3d11 | Delivery::SharedIosurface, Some(0)) => (),
                    (Delivery::Bytes, Some(1..)) => (),
                    _ => return Err(Violation::Payload),
                }
                None
            }
            _ => None,
        };
        if handshake.is_some_and(|v| v != (self.version.major, self.version.minor)) {
            return Err(Violation::Version);
        }
        if handshake.is_some() != self.serial.is_none() {
            return Err(Violation::Serial);
        }
        if handshake.is_some() != self.seen.is_none() {
            return Err(Violation::Seen);
        }
        Ok(())
    }

    /// Write one complete frame without flushing. Supply the current limits
    /// and exact picture bytes (zero for shared, None without admission).
    pub fn write(
        &self,
        w: &mut impl Write,
        limits: Limits,
        admitted: Option<u64>,
    ) -> Result<(), WriteError> {
        Header::prepare(&self.message)
            .and_then(|body| body.finish(self, limits, admitted))
            .map_err(WriteError::Invalid)?
            .write(w, &self.payload)
            .map_err(WriteError::Io)
    }

    /// Read one schema-checked record, reusing scratch for the header.
    /// None means boundary EOF. Supply bootstrap then negotiated limits.
    /// Pass None until picture admission, then the exact packed length
    /// for bytes or zero for shared. Apply [Conversation] before dispatch.
    pub fn read(
        r: &mut impl Read,
        scratch: &mut Vec<u8>,
        limits: Limits,
        admitted: Option<u64>,
    ) -> Result<Option<Self>, ReadError> {
        match Self::read_bounded(r, scratch, limits, admitted, u64::MAX)? {
            None => Ok(None),
            Some((record, None)) => Ok(Some(record)),
            Some((_, Some(_))) => Err(Violation::Limit.into()),
        }
    }

    pub(crate) fn read_bounded(
        r: &mut impl Read,
        scratch: &mut Vec<u8>,
        limits: Limits,
        admitted: Option<u64>,
        store_bytes: u64,
    ) -> Result<Option<(Self, Option<Supplied>)>, ReadError> {
        let Some(prefix) = Prefix::read(r, limits, admitted)? else {
            return Ok(None);
        };
        prefix.header(r, scratch)?;
        let mut value = json::parse(scratch)?;
        let fields = value.as_object_mut().ok_or(Violation::Json)?;
        let worker = json::decode(fields.remove("worker").ok_or(Violation::Json)?)?;
        let serial = fields.remove("serial").map(json::decode).transpose()?;
        let seen = fields.remove("seen").map(json::decode).transpose()?;
        let message = Message::decode(prefix.kind, value)?;
        let mut record = Self {
            version: prefix.version,
            worker,
            serial,
            seen,
            message,
            payload: Vec::new(),
        };
        record.validate(admitted)?;
        // Apply the original header to the conversation before answering
        // a drained Supply, so the next command sees the correct serial.
        if let (Message::Supply(s), Some(error)) =
            (&record.message, prefix.supply_error(store_bytes))
        {
            prefix.drain(r)?;
            let reply = Supplied {
                key: s.key,
                error: Some(error),
            };
            return Ok(Some((record, Some(reply))));
        }
        record.payload = prefix.payload(r)?;
        Ok(Some((record, None)))
    }
}
