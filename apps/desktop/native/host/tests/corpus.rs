//! Golden records and a duplex transcript for implementations of the worker wire.

use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, fmt::Write, fs, path::Path};
use weftcut_host::wire::*;

#[path = "corpus/coverage.rs"]
mod coverage;
#[path = "corpus/examples.rs"]
mod examples;
#[path = "corpus/transcript.rs"]
mod transcript;

const RECORDS: &str = "records.jsonl";
const CONVERSATION: &str = "conversation.jsonl";
const REGENERATE: &str =
    "cargo test --locked -p weftcut-host --test corpus write_corpus -- --ignored --nocapture";

struct Example {
    name: String,
    from: Endpoint,
    record: Record,
}

fn sender_name(from: Endpoint) -> &'static str {
    match from {
        Endpoint::Main => "main",
        Endpoint::Worker => "worker",
    }
}

fn record(sender: &Conversation, from: Endpoint, message: Message) -> Record {
    let serial = match message {
        Message::Hello(_) | Message::HelloAck(_) => None,
        _ => Some(sender.next_serial(from).unwrap()),
    };
    let payload = match &message {
        Message::PictureAnswer(a) if a.reason.is_none() => examples::PIXELS.to_vec(),
        Message::Picture(p) if p.delivery == Delivery::Bytes => examples::PIXELS.to_vec(),
        _ => vec![],
    };
    Record {
        version: Version::CURRENT,
        worker: sender.worker(),
        serial,
        seen: serial.map(|_| sender.seen(from)),
        message,
        payload,
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Line {
    name: String,
    from: String,
    frame: String,
}

impl Line {
    fn sender(&self) -> Endpoint {
        [Endpoint::Main, Endpoint::Worker]
            .into_iter()
            .find(|&from| sender_name(from) == self.from)
            .unwrap_or_else(|| panic!("{} has unknown sender {}", self.name, self.from))
    }

    fn decode(&self, limits: Limits, admitted: Option<u64>) -> Record {
        let bytes: Vec<_> = self
            .frame
            .as_bytes()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect();
        assert_eq!(bytes.len() * 2, self.frame.len(), "{}", self.name);
        let mut input = bytes.as_slice();
        let r = Record::read(&mut input, &mut vec![], limits, admitted)
            .unwrap_or_else(|error| panic!("{} failed to decode {error:?}", self.name))
            .expect("empty frame");
        assert!(input.is_empty(), "trailing bytes in {}", self.name);
        r
    }
}

fn admission(r: &Record) -> Option<u64> {
    (r.message.kind() == Kind::Picture).then_some(r.payload.len() as u64)
}

fn jsonl(examples: Vec<Example>) -> String {
    let mut names = BTreeSet::new();
    let mut out = String::new();
    for Example { name, from, record } in examples {
        assert!(names.insert(name.clone()), "duplicate example {name}");
        let mut bytes = vec![];
        record
            .write(&mut bytes, examples::LIMITS, admission(&record))
            .unwrap();
        let mut frame = String::new();
        for byte in bytes {
            write!(frame, "{byte:02x}").unwrap();
        }
        let line = Line {
            name,
            from: sender_name(from).into(),
            frame,
        };
        writeln!(out, "{}", serde_json::to_string(&line).unwrap()).unwrap();
    }
    out
}

fn files() -> [(&'static str, String); 2] {
    [
        (RECORDS, jsonl(examples::records())),
        (CONVERSATION, jsonl(transcript::conversation())),
    ]
}

fn path(file: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/corpus")
        .join(file)
}

#[test]
fn corpus_is_current() {
    for (file, generated) in files() {
        let checked_in =
            fs::read(path(file)).unwrap_or_else(|e| panic!("{file} {e}. Run {REGENERATE}"));
        assert!(
            checked_in == generated.as_bytes(),
            "{file} differs. Run {REGENERATE}"
        );
    }
}

fn read(file: &str) -> Vec<Line> {
    fs::read_to_string(path(file))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn corpus_decodes_and_conversation_delivers() {
    let lines = read(RECORDS);
    let expected = examples::records();
    assert_eq!(lines.len(), expected.len());
    for (line, example) in lines.into_iter().zip(expected) {
        assert_eq!(line.name, example.name);
        assert_eq!(line.sender(), example.from, "{}", line.name);
        let decoded = line.decode(examples::LIMITS, admission(&example.record));
        assert_eq!(decoded, example.record, "{}", line.name);
    }

    let mut pair = transcript::Pair::new();
    for line in read(CONVERSATION) {
        let from = line.sender();
        let (_, receiver) = pair.ends(from);
        let decoded = line.decode(receiver.limits(), receiver.admitted());
        pair.deliver(&line.name, from, &decoded);
    }
    pair.assert_closed();
}

#[test]
#[ignore = "regenerates the checked-in wire corpus"]
fn write_corpus() {
    for (file, contents) in files() {
        fs::write(path(file), &contents).unwrap();
        println!("--- BEGIN {file} ---\n{contents}--- END {file} ---");
    }
}
