//! One port descriptor per message. A zero tag introduces the return port.
//! Surface messages carry the matching Grant reservation.

use std::ffi::CString;

const COMPLEX: u32 = 0x8000_0000;
const COPY_SEND: u8 = 19;
const MAKE_SEND: u8 = 20;
const PORT_SEND: u8 = 17;
const RECEIVE: i32 = 1;
const PORT_LIMITS_INFO: i32 = 1;
const SEND_TIMED_OUT: i32 = 0x10000004;
// A withdrawn answer can cross its replacement. The pipe reader must
// consume that answer before it can process another Stage.
const MAX_QUEUE: u32 = 1024;
pub const MAX_OUTPUTS: u16 = (MAX_QUEUE / 2) as u16;
const SEND_NOW: i32 = 1 | 0x10;
const RECEIVE_NOW_WITH_AUDIT: i32 = 2 | 0x100 | (3 << 24);
const TOO_LARGE: i32 = 0x10004004;

#[repr(C)]
#[derive(Default)]
struct Message {
    bits: u32,
    size: u32,
    remote: u32,
    local: u32,
    voucher: u32,
    id: i32,
    count: u32,
    port: u32,
    pad: [u8; 6],
    disposition: u8,
    kind: u8,
    tag: [u8; 8],
}

#[repr(C)]
#[derive(Default)]
struct Packet {
    message: Message,
    trailer_type: u32,
    trailer_size: u32,
    sequence: u32,
    security: [u32; 2],
    audit: [u32; 8],
}

const SIZE: u32 = size_of::<Message>() as u32;
const _: () = assert!(SIZE == 48 && size_of::<Packet>() == 100);

extern "C" {
    static bootstrap_port: u32;
    static mach_task_self_: u32;
    fn bootstrap_check_in(bp: u32, name: *const libc::c_char, port: *mut u32) -> i32;
    fn bootstrap_look_up(bp: u32, name: *const libc::c_char, port: *mut u32) -> i32;
    fn mach_port_allocate(task: u32, right: i32, port: *mut u32) -> i32;
    fn mach_port_set_attributes(
        task: u32,
        port: u32,
        flavor: i32,
        info: *const u32,
        count: u32,
    ) -> i32;
    fn mach_port_mod_refs(task: u32, name: u32, right: i32, delta: i32) -> i32;
    fn mach_port_deallocate(task: u32, port: u32) -> i32;
    fn mach_msg(
        msg: *mut Message,
        options: i32,
        send: u32,
        receive: u32,
        port: u32,
        timeout: u32,
        notify: u32,
    ) -> i32;
    fn mach_msg_destroy(msg: *mut Message);
}

#[link(name = "bsm")]
extern "C" {
    fn audit_token_to_pid(token: AuditToken) -> i32;
}

#[repr(C)]
struct AuditToken([u32; 8]);

fn check(operation: &str, code: i32) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("{operation} failed ({code:#x})"))
    }
}

fn service(name: &str) -> Result<CString, String> {
    if name.is_empty() || name.len() >= 128 {
        return Err("invalid bootstrap name".into());
    }
    CString::new(name).map_err(|e| e.to_string())
}

#[derive(Debug)]
pub struct Right(pub(super) u32);

impl Drop for Right {
    fn drop(&mut self) {
        // SAFETY: Each Right owns one send reference, including after peer death.
        unsafe {
            mach_port_deallocate(mach_task_self_, self.0);
        }
    }
}

impl Right {
    fn send(&self, port: u32, disposition: u8, tag: u64) -> Result<(), String> {
        let mut message = Message {
            bits: COMPLEX | u32::from(COPY_SEND),
            size: SIZE,
            remote: self.0,
            count: 1,
            port,
            disposition,
            tag: tag.to_ne_bytes(),
            ..Default::default()
        };
        // SAFETY: Both descriptors borrow live rights for the send.
        let code = unsafe { mach_msg(&mut message, SEND_NOW, SIZE, 0, 0, 0, 0) };
        if code == SEND_TIMED_OUT {
            // LANDMINE: A timed-out Mach send returns both send rights
            // in a pseudo-receive, including the destination reference.
            drop(Right(message.remote));
            drop(Right(message.port));
        }
        check("Mach send", code)
    }

    pub(super) fn send_surface(
        &self,
        surface: &objc2_io_surface::IOSurfaceRef,
        tag: u64,
    ) -> Result<(), String> {
        let port = Right(surface.create_mach_port());
        if port.0 == 0 {
            return Err("IOSurface Mach port creation failed".into());
        }
        self.send(port.0, COPY_SEND, tag)
    }

    pub fn surface(
        &self,
    ) -> Option<objc2_core_foundation::CFRetained<objc2_io_surface::IOSurfaceRef>> {
        objc2_io_surface::IOSurfaceRef::lookup_from_mach_port(self.0)
    }
}

#[derive(Debug)]
pub struct Inbox(u32);

impl Drop for Inbox {
    fn drop(&mut self) {
        // SAFETY: Release only our receive right, including its queued messages.
        unsafe {
            mach_port_mod_refs(mach_task_self_, self.0, RECEIVE, -1);
        }
    }
}

impl Inbox {
    pub fn register(name: &str) -> Result<Self, String> {
        let name = service(name)?;
        let mut port = 0;
        // SAFETY: The name and output live through this bootstrap call.
        check("bootstrap check-in", unsafe {
            bootstrap_check_in(bootstrap_port, name.as_ptr(), &mut port)
        })?;
        Ok(Self(port))
    }

    fn introduce(name: &str) -> Result<Self, String> {
        let name = service(name)?;
        let mut port = 0;
        // SAFETY: Both calls return one owned right on success.
        unsafe {
            check(
                "bootstrap lookup",
                bootstrap_look_up(bootstrap_port, name.as_ptr(), &mut port),
            )?;
            let service = Right(port);
            check(
                "Mach inbox",
                mach_port_allocate(mach_task_self_, RECEIVE, &mut port),
            )?;
            let inbox = Self(port);
            check(
                "Mach grant queue",
                mach_port_set_attributes(mach_task_self_, port, PORT_LIMITS_INFO, &MAX_QUEUE, 1),
            )?;
            service.send(port, MAKE_SEND, 0)?;
            Ok(inbox)
        }
    }

    // The sender enqueues before writing HelloAck or Grant on the pipe.
    pub fn receive(&self, peer: u32, tag: u64) -> Result<Right, String> {
        loop {
            let (right, sender, reservation) = self.next_right()?;
            if sender != peer {
                continue;
            }
            if reservation != tag {
                return Err("Mach reservation mismatch".into());
            }
            return Ok(right);
        }
    }

    fn next_right(&self) -> Result<(Right, u32, u64), String> {
        loop {
            let mut packet = Packet::default();
            let ptr = std::ptr::addr_of_mut!(packet).cast::<Message>();
            // SAFETY: Packet includes room for the requested audit trailer.
            // Without MACH_RCV_LARGE the kernel discards oversized messages.
            let code = unsafe {
                mach_msg(
                    ptr,
                    RECEIVE_NOW_WITH_AUDIT,
                    0,
                    size_of::<Packet>() as u32,
                    self.0,
                    0,
                    0,
                )
            };
            if code == TOO_LARGE {
                continue;
            }
            check("Mach receive", code)?;
            let msg = &mut packet.message;
            if msg.size == SIZE
                && msg.bits & COMPLEX != 0
                && msg.count == 1
                && msg.kind == 0
                && msg.disposition == PORT_SEND
                && msg.port != 0
            {
                let right = Right(std::mem::take(&mut msg.port));
                let tag = u64::from_ne_bytes(msg.tag);
                // SAFETY: Only this exact message size puts the requested
                // kernel audit trailer here. The descriptor is now null.
                let sender = unsafe {
                    mach_msg_destroy(ptr);
                    audit_token_to_pid(AuditToken(packet.audit))
                };
                return Ok((right, sender as u32, tag));
            }
            // SAFETY: Destroy the entire kernel-delivered message on rejection.
            unsafe {
                mach_msg_destroy(ptr);
            }
        }
    }
}

#[derive(Debug)]
pub struct Parent {
    pid: u32,
    inbox: Inbox,
}

impl Parent {
    pub fn connect(name: &str) -> Result<Self, String> {
        // SAFETY: getppid takes no arguments and borrows nothing.
        let pid = unsafe { libc::getppid() };
        if pid <= 1 {
            return Err("missing launch parent".into());
        }
        Ok(Self {
            pid: pid as u32,
            inbox: Inbox::introduce(name)?,
        })
    }

    pub fn receive(&self, reservation: u64) -> Result<Right, String> {
        self.inbox.receive(self.pid, reservation)
    }
}

#[cfg(test)]
mod tests;
