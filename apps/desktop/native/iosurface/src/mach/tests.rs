use super::*;
use crate::Pool;

const DEAD_NAME: i32 = 4;

extern "C" {
    fn mach_port_get_refs(task: u32, port: u32, right: i32, refs: *mut u32) -> i32;
}

fn refs(port: u32, right: i32) -> Option<u32> {
    let mut count = 0;
    // SAFETY: The kernel fills the count for a live name in our task.
    let result = unsafe { mach_port_get_refs(mach_task_self_, port, right, &mut count) };
    (result == 0).then_some(count)
}

fn pair(label: &str) -> (Inbox, Right) {
    let pid = std::process::id();
    let name = format!("test.{label}.{pid}");
    let main = Inbox::register(&name).unwrap();
    let worker = Inbox::introduce(&name).unwrap();
    let right = main.receive(pid, 0).unwrap();
    (worker, right)
}

#[test]
fn bootstrap_rejects_truncation_and_releases_the_name_on_drop() {
    assert_eq!(Inbox::register("").unwrap_err(), "invalid bootstrap name");
    assert_eq!(
        Inbox::register(&"x".repeat(128)).unwrap_err(),
        "invalid bootstrap name"
    );
    let name = format!("test.reuse.{}", std::process::id());
    let inbox = Inbox::register(&name).unwrap();
    assert!(Inbox::register(&name).is_err());
    drop(inbox);
    Inbox::register(&name).unwrap();
}

#[test]
fn two_maximum_grants_fit_without_receiving() {
    let (worker, right) = pair("window");
    let pool = Pool::allocate(4, 4, MAX_OUTPUTS).unwrap();
    let n = u64::from(MAX_OUTPUTS);
    let first: Vec<_> = (1..=n).collect();
    let second: Vec<_> = (n + 1..=2 * n).collect();
    pool.send(&right, &first).unwrap();
    pool.send(&right, &second).unwrap();
    for tag in first.into_iter().chain(second) {
        let surface = worker
            .receive(std::process::id(), tag)
            .unwrap()
            .surface()
            .unwrap();
        assert_eq!(surface.width(), 4);
    }
}

#[test]
fn invalid_pool_and_reservations_fail_before_any_transfer() {
    let (worker, right) = pair("bounds");
    for (w, h, n) in [(0, 4, 1), (4, 0, 1), (4, 4, 0)] {
        assert!(Pool::allocate(w, h, n).is_err());
    }
    let Err(error) = Pool::allocate(4, 4, MAX_OUTPUTS + 1) else {
        panic!("oversize pool")
    };
    assert!(error.contains("Mach grant limit"));
    let pool = Pool::allocate(4, 4, 2).unwrap();
    for invalid in [&[1][..], &[1, 2, 3], &[1, 0]] {
        assert!(pool.send(&right, invalid).is_err());
        assert!(worker.receive(std::process::id(), 1).is_err());
    }
}

#[test]
fn timeout_returns_destination_and_surface_references() {
    let (worker, right) = pair("timeout");
    // SAFETY: MACH_PORT_LIMITS_INFO takes a single queue limit.
    unsafe {
        check(
            "shrink inbox",
            mach_port_set_attributes(mach_task_self_, worker.0, PORT_LIMITS_INFO, &1, 1),
        )
        .unwrap();
    }
    let pool = Pool::allocate(4, 4, 1).unwrap();
    let surface = Right(pool.surface(0).create_mach_port());
    let port = surface.0;
    let destination = right.0;
    right.send(port, COPY_SEND, 1).unwrap();
    let before = (refs(destination, 0), refs(port, 0));
    assert!(right.send(port, COPY_SEND, 2).is_err());
    assert_eq!((refs(destination, 0), refs(port, 0)), before);
    drop(surface);
    drop(right);
    assert_eq!(refs(port, 0), None);
    assert_eq!(refs(destination, 0), Some(0));
    drop(worker);
    assert_eq!(refs(destination, RECEIVE), None);
}

#[test]
fn a_dead_destination_takes_no_references() {
    let (worker, right) = pair("dead");
    let pool = Pool::allocate(4, 4, 1).unwrap();
    let surface = Right(pool.surface(0).create_mach_port());
    drop(worker);
    let before = (refs(right.0, DEAD_NAME), refs(surface.0, 0));
    assert_eq!(before, (Some(1), Some(1)));
    assert!(right.send(surface.0, COPY_SEND, 1).is_err());
    assert_eq!((refs(right.0, DEAD_NAME), refs(surface.0, 0)), before);
}

#[test]
fn only_the_audited_sender_and_reservation_can_supply_a_right() {
    let (worker, right) = pair("audit");
    let pid = std::process::id();
    let pool = Pool::allocate(16, 32, 1).unwrap();
    pool.send(&right, &[1]).unwrap();
    assert!(worker.receive(pid + 1, 1).is_err());
    pool.send(&right, &[1]).unwrap();
    assert!(worker.receive(pid, 2).is_err());
    pool.send(&right, &[2]).unwrap();
    let surface = worker.receive(pid, 2).unwrap().surface().unwrap();
    assert_eq!(surface.width(), 16);
    assert_eq!(surface.height(), 32);
    assert_eq!(surface.pixel_format(), u32::from_be_bytes(*b"RGBA"));
    drop(surface);
    drop(worker);
    assert_eq!(
        pool.handles()[0],
        (std::ptr::from_ref(pool.surface(0)) as usize).to_ne_bytes()
    );
}

#[repr(C)]
struct Raw {
    message: Message,
    extra: [u32; 64],
}

#[test]
fn malformed_messages_are_destroyed_before_the_next_introduction() {
    let (inbox, destination) = pair("shape");
    let (source, send) = pair("source");
    let id = std::process::id();
    let refs_before = refs(send.0, 0);
    for shape in [
        "simple",
        "empty",
        "two",
        "memory",
        "ports",
        "receive",
        "null",
        "short",
        "extended",
        "oversized",
    ] {
        let mut raw = Raw {
            message: Message {
                bits: COMPLEX | u32::from(COPY_SEND),
                size: SIZE,
                remote: destination.0,
                count: 1,
                port: send.0,
                disposition: COPY_SEND,
                ..Default::default()
            },
            extra: [0; 64],
        };
        let msg = &mut raw.message;
        let mut moved = None;
        let ports = [send.0];
        match shape {
            "simple" => {
                msg.bits &= !COMPLEX;
                msg.disposition = PORT_SEND;
            }
            "empty" => {
                msg.count = 0;
                msg.disposition = PORT_SEND;
            }
            "two" => {
                msg.count = 2;
                msg.size = 52;
                msg.tag[..4].copy_from_slice(&send.0.to_ne_bytes());
                raw.extra[0] = u32::from(COPY_SEND) << 16;
            }
            "memory" | "ports" => {
                let address = (ports.as_ptr() as usize).to_ne_bytes();
                msg.port = u32::from_ne_bytes(address[..4].try_into().unwrap());
                msg.pad[..4].copy_from_slice(&address[4..]);
                msg.pad[5] = 1;
                if shape == "memory" {
                    msg.kind = 1;
                    msg.disposition = 0;
                    msg.tag = 4u64.to_ne_bytes();
                } else {
                    msg.kind = 2;
                    msg.tag = 1u64.to_ne_bytes();
                }
            }
            "receive" => {
                let (receive, reference) = pair("move");
                msg.disposition = 16;
                msg.port = receive.0;
                moved = Some(reference);
                std::mem::forget(receive);
            }
            "null" => msg.port = 0,
            "short" => msg.size -= 4,
            "extended" => msg.size += 4,
            "oversized" => msg.size = size_of::<Raw>() as u32,
            _ => unreachable!(),
        }
        let size = msg.size;
        // SAFETY: Raw covers every variant including the second descriptor.
        // The OOL source remains live until mach_msg has copied it.
        check(shape, unsafe {
            mach_msg(
                std::ptr::addr_of_mut!(raw).cast(),
                SEND_NOW,
                size,
                0,
                0,
                0,
                0,
            )
        })
        .unwrap();
        destination.send(send.0, COPY_SEND, 9).unwrap();
        let (accepted, sender, tag) = inbox
            .next_right()
            .unwrap_or_else(|e| panic!("{shape}: {e}"));
        assert_eq!((accepted.0, sender, tag), (send.0, id, 9), "{shape}");
        drop(accepted);
        assert!(inbox.receive(id, 0).is_err(), "{shape} left a message");
        assert_eq!(refs(send.0, 0), refs_before, "{shape}");
        if let Some(reference) = moved {
            let name = reference.0;
            assert_eq!(refs(name, RECEIVE), Some(0), "{shape}");
            drop(reference);
            assert_eq!(refs(name, RECEIVE), None, "{shape}");
        }
    }
    drop(source);
}
