use super::*;
use std::{
    io::{pipe, Read, Write},
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::Duration,
};

fn value(writer: &std::io::PipeWriter) -> u64 {
    u64::from_le_bytes(crate::handle_to_bytes(HANDLE(writer.as_raw_handle())))
}

#[test]
fn local_duplicate_survives_the_original() {
    let owner = HandleOwner::current().unwrap();
    assert_eq!(owner.pid(), std::process::id());
    let (mut reader, writer) = pipe().unwrap();
    let mut copy = std::io::PipeWriter::from(owner.duplicate(value(&writer)).unwrap());
    drop(writer);
    copy.write_all(b"local").unwrap();
    let mut bytes = [0; 5];
    reader.read_exact(&mut bytes).unwrap();
    assert_eq!(&bytes, b"local");
}

#[test]
fn unknown_and_pseudo_handles_never_become_owned() {
    let owner = HandleOwner::current().unwrap();
    let (_reader, writer) = pipe().unwrap();
    for invalid in [
        0,
        0x7fff_fffc,
        u64::from(u32::MAX),
        u64::MAX,
        value(&writer) | 1,
        value(&writer) | (1 << 32),
    ] {
        assert!(owner.duplicate(invalid).is_err(), "{invalid}");
    }
}

#[test]
fn a_process_that_does_not_predate_the_child_cannot_be_its_parent() {
    assert!(HandleOwner::older_process(std::process::id()).is_err());
}

#[test]
fn child_duplicates_only_from_its_launch_parent() {
    const PIPE: &str = "WEFTCUT_TEST_OWNER_PIPE";
    const PID: &str = "WEFTCUT_TEST_OWNER_PID";
    if let Ok(handle) = std::env::var(PIPE) {
        let owner = HandleOwner::parent().unwrap();
        assert_eq!(owner.pid().to_string(), std::env::var(PID).unwrap());
        let duplicate = owner.duplicate(handle.parse().unwrap()).unwrap();
        std::io::PipeWriter::from(duplicate)
            .write_all(b"parent")
            .unwrap();
        return;
    }
    struct Guard(Child);
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let (mut reader, writer) = pipe().unwrap();
    let mut child = Guard(
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "owner::tests::child_duplicates_only_from_its_launch_parent",
            ])
            .env(PIPE, value(&writer).to_string())
            .env(PID, std::process::id().to_string())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut stdout = child.0.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut log = String::new();
        stdout.read_to_string(&mut log).unwrap();
        let _ = tx.send(log);
    });
    let log = rx.recv_timeout(Duration::from_secs(90)).unwrap();
    assert!(child.0.wait().unwrap().success(), "{log}");
    drop(writer);
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).unwrap();
    assert_eq!(&bytes, b"parent");
}
