//! Process entry point for the desktop playback worker.
#![forbid(unsafe_code)]

use std::{
    collections::BTreeMap, env, io, process::ExitCode, str::FromStr, sync::Arc, time::Duration,
};
use weftcut_engine::cursor::SeekPolicy;
use weftcut_host::{
    transport::Allowance,
    wire::{Delivery, Limits, Mode, U},
    worker::{self, Ending, Launch},
    DecoderFactory,
};

const EXPIRED: u8 = 6;

struct Arguments(BTreeMap<String, String>);

impl Arguments {
    fn read() -> Result<Self, String> {
        let mut values = BTreeMap::new();
        let mut args = env::args_os().skip(1).map(|s| {
            s.into_string()
                .map_err(|_| "expected Unicode launch arguments")
        });
        while let Some(name) = args.next() {
            let name = name?;
            let value = args
                .next()
                .ok_or_else(|| format!("missing value for {name}"))??;
            if values.insert(name.clone(), value).is_some() {
                return Err(format!("duplicate {name}"));
            }
        }
        Ok(Self(values))
    }

    fn take(&mut self, key: &str) -> Result<String, String> {
        self.0.remove(key).ok_or_else(|| format!("missing {key}"))
    }

    fn number<T: FromStr>(&mut self, key: &str) -> Result<T, String> {
        let s = self.take(key)?;
        if s.bytes().all(|b| b.is_ascii_digit()) {
            if let Ok(n) = s.parse() {
                return Ok(n);
            }
        }
        Err(format!("invalid {key}"))
    }

    fn launch(mut self) -> Result<(Launch, DecoderFactory), String> {
        let worker = U(self.number("--worker")?);
        if worker.0 == 0 {
            return Err("zero --worker".into());
        }
        let mode = match self.take("--mode")?.as_str() {
            "viewer" => Mode::Viewer,
            "inspection" => Mode::Inspection,
            _ => return Err("invalid --mode".into()),
        };
        let delivery = match self.take("--delivery")?.as_str() {
            "bytes" => Delivery::Bytes,
            #[cfg(target_os = "macos")]
            "shared-iosurface" => Delivery::SharedIosurface,
            "shared-d3d11" => Delivery::SharedD3d11,
            _ => return Err("invalid --delivery".into()),
        };
        #[cfg(not(windows))]
        if delivery == Delivery::SharedD3d11 {
            return Err("shared-d3d11 requires Windows".into());
        }
        let limits = Limits {
            max_header_bytes: self.number("--max-header-bytes")?,
            max_payload_bytes: U(self.number("--max-payload-bytes")?),
        };
        if limits.max_header_bytes == 0 || isize::try_from(limits.max_payload_bytes.0).is_err() {
            return Err("invalid record limits".into());
        }
        let allowance = Allowance {
            lifecycle: self.number::<u16>("--lifecycle")?.into(),
            progress: self.number::<u16>("--progress")?.into(),
            pictures: self.number::<u16>("--pictures")?.into(),
            picture_bytes: self.number("--picture-bytes")?,
        };
        if allowance.lifecycle < 2 {
            return Err("--lifecycle must cover retirement and a park receipt".into());
        }
        if mode == Mode::Viewer && allowance.pictures == 0 {
            return Err("viewer needs a nonzero picture allowance".into());
        }
        if mode == Mode::Viewer
            && delivery == Delivery::Bytes
            && (limits.max_payload_bytes.0 == 0 || allowance.picture_bytes == 0)
        {
            return Err("byte viewer needs nonzero payload allowances".into());
        }
        let store_bytes = self.number("--store-bytes")?;
        let progress_us = self.number("--progress-us")?;
        let retirement = Duration::from_millis(self.number::<u32>("--retirement-ms")?.into());
        if retirement.is_zero() {
            return Err("zero --retirement-ms".into());
        }
        let factory = DecoderFactory::new(self.number("--software-threads")?)
            .ok_or("invalid --software-threads")?;
        let seek = SeekPolicy::new(
            self.number("--seek-seed-us")?,
            self.number("--seek-min-us")?,
            self.number("--seek-max-us")?,
            self.number("--seek-history-weight")?,
        )
        .ok_or("inverted seek bounds")?;
        #[cfg(target_os = "macos")]
        let parent = if delivery == Delivery::SharedIosurface {
            Some(Arc::new(weftcut_iosurface::Parent::connect(
                &self.take("--rendezvous")?,
            )?))
        } else {
            None
        };
        if let Some(name) = self.0.keys().next() {
            return Err(format!("unknown launch argument {name}"));
        }
        Ok((
            Launch {
                worker,
                #[cfg(target_os = "macos")]
                parent,
                #[cfg(windows)]
                owner: match delivery {
                    Delivery::Bytes | Delivery::SharedIosurface => None,
                    Delivery::SharedD3d11 => Some(
                        weftcut_d3d::HandleOwner::parent()
                            .map_err(|e| format!("cannot pin shared texture parent: {e}"))?,
                    ),
                },
                mode,
                delivery,
                limits,
                allowance,
                store_bytes,
                progress_us,
                retirement,
                on_stuck: || std::process::exit(i32::from(EXPIRED)),
            },
            factory.with_seek_policy(seek),
        ))
    }
}

fn start() -> Result<Ending, String> {
    let (config, factory) = Arguments::read()?.launch()?;
    worker::run(io::stdin(), io::stdout(), config, Arc::new(factory)).map_err(|e| e.to_string())
}

fn main() -> ExitCode {
    let code = match start() {
        Ok(Ending::Bye) => 0,
        Err(e) => {
            eprintln!("launch failed: {e}");
            2
        }
        Ok(Ending::ApplicationLost) => 3,
        Ok(Ending::Protocol(v)) => {
            eprintln!("protocol fault: {v:?}");
            4
        }
        Ok(Ending::Transport) => 5,
        Ok(Ending::Deadline) => EXPIRED,
    };
    ExitCode::from(code)
}
