//! The application's side of a shared grant, including its original handles.
use super::*;
use weftcut_d3d::{
    test_support::{skip_without_hardware, Pool},
    HandleOwner,
};

pub fn config(mode: Mode) -> worker::Launch {
    let mut config = launch(mode);
    config.transport = Transport::SharedD3d11;
    config.owner = Some(HandleOwner::current().unwrap());
    config.limits.max_payload_bytes = U(0);
    config.allowance.picture_bytes = 0;
    config
}

// TS_25 is the embedded 25 fps H.264 clip. Match its canvas and
// leave identity geometry and opaque coverage for the SDR comparison.
pub fn video(command: u64) -> Stage {
    let mut s = Stage {
        transport: Transport::SharedD3d11,
        require_hardware: true,
        ..stage(command, 1)
    };
    let root = &mut s.project.get_mut("compositions").unwrap()["timeline"];
    root["width"] = 192.into();
    root["height"] = 144.into();
    root["fps"] = json!({"num":25,"den":1});
    root["tracks"][0]["layers"][0]["params"]["opacity"]["value"] = 1.into();
    s.project.get_mut("media_pool").unwrap()["item0"]["decode_path"]["lane"] = "d3d11va".into();
    s
}

impl App {
    pub fn shared_plan(&mut self, s: Stage) -> Option<Box<Planned>> {
        let command = s.command;
        self.send(s);
        match self.next_of(&[Kind::Planned, Kind::Refused]).message {
            Message::Planned(p) => {
                assert_eq!(p.transport, Transport::SharedD3d11);
                assert!(p.adapter_luid.is_some());
                Some(p)
            }
            Message::Refused(f) if f.reason == Reason::Refused(Refusal::Adapter) => {
                assert_eq!(self.ended(command.0).reason, f.reason);
                skip_without_hardware("DX12 hardware adapter");
                None
            }
            other => panic!("{other:?}"),
        }
    }

    pub fn shared_grant(&self, p: &Planned, count: u16) -> (Grant, Pool) {
        let mut grant = self.grant(p);
        let luid = p.adapter_luid.clone().unwrap();
        let pool = Pool::new(&luid, (p.width, p.height), count);
        grant.outputs = Outputs::Shared {
            output_set: U(p.command.0 + 100),
            width: p.width,
            height: p.height,
            format: Rgba::Rgba8,
            alpha: Premultiplied::Premultiplied,
            adapter_luid: luid,
            owner_pid: std::process::id(),
            handles: (0..count).map(|i| U(pool.value(i))).collect(),
            reservation_ids: (1..=u64::from(count)).map(U).collect(),
        };
        (grant, pool)
    }

    pub fn shared_ready(&mut self, p: &Planned) -> Ready {
        let Message::Ready(r) = self.next(Kind::Ready).message else {
            unreachable!()
        };
        assert_eq!(
            (r.transport, r.scope, r.plan),
            (Transport::SharedD3d11, p.scope, p.plan)
        );
        *r
    }

    pub fn decoded_picture(&mut self) -> Option<Box<Picture>> {
        let r = self.next_of(&[Kind::Picture, Kind::Ended]);
        if let Message::Ended(end) = &r.message {
            if matches!(&end.reason,Reason::Source(f) if f.kind==SourceFailureKind::Negotiation && f.phase==SourcePhase::Open)
            {
                skip_without_hardware("H.264 D3D11VA decoder on compositor adapter");
                return None;
            }
            panic!("{:?}", end.reason)
        }
        Some(Self::picture_record(r))
    }

    pub fn picture_record(r: Record) -> Box<Picture> {
        assert!(r.payload.is_empty());
        let Message::Picture(p) = r.message else {
            unreachable!()
        };
        assert_eq!(p.payload_kind, Payload::Shared);
        p
    }
}
