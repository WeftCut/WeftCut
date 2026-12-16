//! Replay a 1× clock capture in virtual time. No audio or GPU device required.
use serde::Deserialize;
use serde_json::json;
use std::{error::Error, fs::File, sync::Arc};
use weftcut_playback::{Grid, Observation, Session, Step, Update};

#[derive(Deserialize)]
struct Recording {
    num: u32,
    den: u32,
    #[serde(rename = "durationUs")]
    duration_us: i64,
    runs: Vec<Vec<(i64, i64, String)>>,
}

fn drive(session: &mut Session<()>, now: i64) -> Option<i64> {
    loop {
        match session.poll(now) {
            Step::Render { frame, .. } => assert!(session.finish(frame, now)),
            Step::WakeAt(t) => {
                assert!(t > now);
                return Some(t);
            }
            Step::Idle => return None,
        }
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let path = std::env::args_os().nth(1).ok_or("expected clock.json")?;
    let rec: Recording = serde_json::from_reader(File::open(path)?)?;
    let grid = Grid::new(rec.num, rec.den, rec.duration_us).ok_or("invalid grid")?;
    if rec.runs.is_empty() {
        return Err("no recordings".into());
    }
    for (run, samples) in rec.runs.into_iter().enumerate() {
        let mut session = Session::new(Arc::new(()), grid);
        let mut deadline = None;
        let mut previous = None;
        let mut next_update = 0;
        let mut corrections = 0;
        let mut errors = vec![];
        let mut different = 0;
        for (now, audible_us, _) in samples {
            if now < 0 || audible_us < 0 || previous.is_some_and(|t| now <= t) {
                return Err("invalid or out-of-order recording".into());
            }
            while let Some(t) = deadline.filter(|&t| t <= now) {
                deadline = drive(&mut session, t);
            }
            if previous.is_some() {
                errors.push(session.predicted_us(now).abs_diff(audible_us));
                if session.position_us(now) != session.inspect(audible_us).position_us {
                    different += 1;
                }
            } else {
                session.attach(now);
            }
            previous = Some(now);
            if now >= next_update {
                let update = session.observe(
                    Observation {
                        epoch: 1,
                        observed_us: now,
                        audible_us,
                        playing: true,
                    },
                    now,
                );
                assert_ne!(update, Update::Rejected);
                corrections += 1;
                next_update = now.saturating_add(100_000);
                deadline = drive(&mut session, now);
            }
        }
        if errors.is_empty() {
            return Err("need at least two samples per run".into());
        }
        errors.sort_unstable();
        let stats = session.stats();
        println!(
            "{}",
            json!({
                "run":run,"anchors":corrections,"predictions":errors.len(),"differentFrame":different,
                "p95ErrorUs":errors[(95 * errors.len()).div_ceil(100)-1],"maxErrorUs":errors.last(),
                "published":stats.published,"skipped":stats.skipped
            })
        );
    }
    Ok(())
}
