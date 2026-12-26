use super::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, Read, Write};

#[derive(Debug, Eq, PartialEq, Serialize, Deserialize)]
struct Header {
    id: U,
    pts: I,
    width: u32,
    output: u16,
    note: Option<String>,
    project: Value,
}

fn header() -> Header {
    Header {
        id: U(u64::MAX),
        pts: I(i64::MIN),
        width: u32::MAX,
        output: u16::MAX,
        note: None,
        project: serde_json::json!({"layers":[{"id":"one"}]}),
    }
}

const LIMITS: Limits = Limits {
    max_header_bytes: 1024,
    max_payload_bytes: U(1024),
};
const BYTES: &[u8] = b"\0\xff\nWCVP\n\x80";

struct Short<T>(T);
impl<T: Read> Read for Short<T> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = buf.len().min(1);
        self.0.read(&mut buf[..n])
    }
}
impl Write for Short<Vec<u8>> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(&buf[..buf.len().min(1)])
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn frame() -> Vec<u8> {
    let mut writer = Vec::new();
    let data = serde_json::to_vec(&header()).unwrap();
    let mut prefix = [0; Prefix::LEN];
    Prefix::checked(
        Version::CURRENT,
        Kind::Picture,
        data.len(),
        BYTES.len(),
        LIMITS,
        Some(BYTES.len() as u64),
    )
    .unwrap()
    .encode(&mut prefix)
    .unwrap();
    writer.write_all(&prefix).unwrap();
    writer.write_all(&data).unwrap();
    writer.write_all(BYTES).unwrap();
    writer
}

#[test]
fn segmentation_preserves_binary_records() {
    let bytes = frame().repeat(3);
    fn assert_records(mut r: impl Read) {
        let mut scratch = Vec::new();
        for _ in 0..3 {
            let prefix = Prefix::read(&mut r, LIMITS, Some(BYTES.len() as u64))
                .unwrap()
                .unwrap();
            assert_eq!(prefix.kind, Kind::Picture);
            prefix.header(&mut r, &mut scratch).unwrap();
            assert_eq!(
                json::decode::<Header>(json::parse(&scratch).unwrap()).unwrap(),
                header()
            );
            assert_eq!(prefix.payload(&mut r).unwrap(), BYTES);
        }
        assert!(Prefix::read(&mut r, LIMITS, None).unwrap().is_none());
    }
    for cut in 0..=bytes.len() {
        assert_records(bytes[..cut].chain(&bytes[cut..]));
    }
    assert_records(Short(&bytes[..]));
}

#[test]
fn prefix_is_little_endian_and_limits_precede_body() {
    let bytes = frame();
    assert_eq!(&bytes[..12], b"WCVP\x0a\0\0\0\x6c\0\0\0");
    let header_len = u32::try_from(serde_json::to_vec(&header()).unwrap().len()).unwrap();
    assert_eq!(&bytes[12..16], &header_len.to_le_bytes());
    assert_eq!(&bytes[16..24], &(BYTES.len() as u64).to_le_bytes());
    let exact = BYTES.len() as u64;
    for (size, payload, kind, admitted, why) in [
        (u32::MAX, 0, Kind::Hello, None, Violation::Limit),
        (1, u64::MAX, Kind::Picture, Some(u64::MAX), Violation::Limit),
        (
            LIMITS.max_header_bytes + 1,
            exact,
            Kind::Picture,
            Some(exact),
            Violation::Limit,
        ),
        (
            1,
            LIMITS.max_payload_bytes.0 + 1,
            Kind::Picture,
            Some(LIMITS.max_payload_bytes.0 + 1),
            Violation::Limit,
        ),
        (1, exact, Kind::Picture, None, Violation::Payload),
        (1, exact - 1, Kind::Picture, Some(exact), Violation::Payload),
        (1, 0, Kind::Picture, Some(exact), Violation::Payload),
        (1, 1, Kind::Hello, None, Violation::Payload),
    ] {
        let mut prefix = bytes[..24].to_vec();
        prefix[8..10].copy_from_slice(&kind.code().to_le_bytes());
        prefix[12..16].copy_from_slice(&size.to_le_bytes());
        prefix[16..].copy_from_slice(&payload.to_le_bytes());
        let mut stream = prefix.as_slice().chain(io::repeat(0)).take(u64::MAX);
        assert!(
            matches!(Prefix::read(&mut stream, LIMITS, admitted), Err(ReadError::Protocol(v)) if v==why)
        );
        assert_eq!(u64::MAX - stream.limit(), 24);
    }
}

#[test]
fn bad_prefix_fields_are_terminal() {
    for (offset, why) in [
        (0, Violation::Magic),
        (4, Violation::Version),
        (8, Violation::Kind),
        (10, Violation::Flags),
    ] {
        let mut bytes = frame();
        bytes[offset] = 255;
        assert!(
            matches!(Prefix::read(&mut bytes.as_slice(), LIMITS, Some(BYTES.len() as u64)), Err(ReadError::Protocol(v)) if v==why)
        );
    }
}

#[test]
fn strict_json_including_nested_duplicates_and_nullable_keys() {
    let good = serde_json::to_string(&header()).unwrap();
    assert!(json::parse(&[255]).is_err());
    for bad in [
        good.replace(r#""one""#, r#""one","\u0069d":"two""#),
        good.replace(r#""note":null"#, r#""note":null,"note":null"#),
        good.replace(r#""note":null,"#, ""),
        good.replace(r#""note""#, r#""extra":false,"note""#),
        good.replace("65535", "65536"),
        good.replace("65535", "1.0"),
        good.replace("65535", "1e0"),
        good.replace("65535", "-1"),
        good.replace("65535", r#""1""#),
        good.replace("4294967295", "4294967296"),
        good.replace("null", "0"),
        good + " {}",
    ] {
        assert!(
            json::parse(bad.as_bytes())
                .and_then(json::decode::<Header>)
                .is_err(),
            "{bad}"
        );
    }
}

#[test]
fn decimal_domains_are_canonical() {
    for bad in [
        "01",
        "+1",
        "-0",
        " 1",
        "1 ",
        "1.0",
        "1e0",
        "",
        "18446744073709551616",
        "-9223372036854775809",
    ] {
        assert!(json::decode::<U>(Value::from(bad)).is_err(), "{bad}");
        assert!(json::decode::<I>(Value::from(bad)).is_err(), "{bad}");
    }
    assert!(json::decode::<U>(Value::from("-1")).is_err());
    assert!(json::decode::<U>(Value::from(1)).is_err());
    assert!(json::decode::<I>(Value::from("9223372036854775808")).is_err());
    for pair in [
        (U(0), I(i64::MAX)),
        (U(u64::MAX), I(i64::MIN)),
        (U(1), I(0)),
    ] {
        let v = serde_json::to_value(pair).unwrap();
        assert_eq!(
            v,
            serde_json::json!([pair.0 .0.to_string(), pair.1 .0.to_string()])
        );
        assert_eq!(json::decode::<(U, I)>(v).unwrap(), pair);
    }
}

#[test]
fn serials_are_contiguous_and_do_not_wrap() {
    for wrong in [1, 2, 4, u64::MAX] {
        let mut serial = Serial::default();
        serial.accept(U(1)).unwrap();
        serial.accept(U(2)).unwrap();
        assert_eq!(serial.accept(U(wrong)), Err(Violation::Serial));
    }
    assert_eq!(Serial(u64::MAX).accept(U(0)), Err(Violation::Serial));
}

#[test]
fn both_header_and_picture_resume_short_writes() {
    let record = tests::record(tests::picture(), 1);
    let mut writer = Short(vec![]);
    record
        .write(
            &mut writer,
            tests::LIMITS,
            Some(record.payload.len() as u64),
        )
        .unwrap();
    assert_eq!(writer.0, tests::bytes(&record));
}
