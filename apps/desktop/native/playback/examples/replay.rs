//! Replay uninterrupted 1× transport runs with instantaneous rendering and output.
//! Each sample is a monotonic timestamp, audible position (both µs), and clock source.

use serde::Deserialize;
use serde_json::json;
use std::{
    error::Error,
    fs::File,
    io::{self, Write},
};
use weftcut_eval::US_PER_MS;
use weftcut_playback::{
    observations, Action, Clock, Completion, Grid, Observation, Publication, PublicationDecision,
    Session, Timing,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recording {
    num: u32,
    den: u32,
    duration_us: i64,
    runs: Vec<Vec<(i64, i64, String)>>,
}

fn drive(session: &mut Session<()>) -> Result<Option<u64>, Box<dyn Error>> {
    loop {
        match session.poll(true) {
            Action::Render(req) => {
                if session.complete(req, ()) != Completion::Ready {
                    return Err("unexpected render outcome".into());
                }
            }
            Action::Publish => {
                if session.finish_publication(Publication::Published)
                    != PublicationDecision::Committed
                {
                    return Err("instantaneous copy discarded".into());
                }
            }
            Action::Ended(reason) => {
                return Err(format!("session ended during replay: {reason:?}").into())
            }
            Action::Wait { until_us } => return Ok(until_us),
        }
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let path = std::env::args_os().nth(1).ok_or("expected clock.json")?;
    let rec: Recording = serde_json::from_reader(File::open(path)?)?;
    let grid = Grid::new(rec.num, rec.den, rec.duration_us)?;
    if rec.runs.is_empty() {
        return Err("no recordings".into());
    }
    // Each recorded run is continuous. No speculative frames or simulated observation outages.
    let timing = Timing::new(0, u64::MAX)?;
    // The headless replay protocol spaces corrections by at least 100 ms (docs/agents/testing.md).
    let interval = 100 * u64::try_from(US_PER_MS)?;
    for (run, samples) in rec.runs.into_iter().enumerate() {
        let (clock, time) = Clock::manual();
        let (mut writer, input) = observations(grid, timing, clock);
        let mut session = Session::new(input);
        let mut deadline = None;
        let mut previous = None;
        let mut next_update = 0;
        let mut corrections = 0_u64;
        let mut comparisons = 0_u64;
        let mut max_error = None;
        let mut different = 0_u64;
        for (timestamp, audible_us, _source) in samples {
            let now = u64::try_from(timestamp)?;
            if audible_us < 0 || previous.is_some_and(|t| t >= now) {
                return Err("invalid or out-of-order recording".into());
            }
            while let Some(t) = deadline.filter(|&t| t <= now) {
                time.advance_to(t)?;
                deadline = drive(&mut session)?;
            }
            time.advance_to(now)?;
            if let Some(p) = session.predicted_us() {
                comparisons = comparisons.saturating_add(1);
                max_error = max_error.max(Some(u64::try_from(p.abs_diff(i128::from(audible_us)))?));
                if grid.nearest(i64::try_from(p).unwrap_or(i64::MAX)) != grid.nearest(audible_us) {
                    different = different.saturating_add(1);
                }
            }
            previous = Some(now);
            if now >= next_update {
                corrections = corrections.checked_add(1).ok_or("sequence exhausted")?;
                writer.observe(Observation {
                    epoch: 1,
                    sequence: corrections,
                    observed_us: now,
                    audible_us,
                    playing: true,
                })?;
                deadline = drive(&mut session)?;
                next_update = now.saturating_add(interval);
            }
        }
        let c = session.end();
        let report = json!({
            "run":run,
            "comparisons":comparisons,
            "corrections":corrections,
            "differentFrames":different,
            "maxErrorUs":max_error,
            "published":c.published,
        });
        writeln!(io::stdout().lock(), "{report}")?;
    }
    Ok(())
}
