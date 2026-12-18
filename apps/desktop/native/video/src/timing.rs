//! Each placement maps the root clock directly into a layer or source.
//! Keep fractions across Group boundaries until selection of an integer PTS.
use serde_json::Value;
use std::ops::Range;
use weftcut_eval::time_mapping::{Affine, Error, Exact};

type Result<T> = std::result::Result<T, String>;
fn exact(r: std::result::Result<Exact, Error>) -> Result<Exact> {
    r.map_err(|e| format!("invalid mapping: {e:?}"))
}
fn whole(t: i64) -> Result<Exact> {
    exact(Exact::new(t, 1))
}
fn rational(value: &Value) -> Result<Exact> {
    exact(Exact::from_wire(
        value["num"].as_i64().ok_or("numerator")?,
        value["den"].as_i64().ok_or("denominator")?,
    ))
}

#[derive(Clone, Copy)]
pub(crate) struct Clock(Affine);

impl Clock {
    pub fn root() -> Self {
        Self(Affine::new(Exact::ZERO, Exact::ONE).unwrap())
    }
    pub fn project(self, range: Range<i64>, visible: &Range<i64>) -> Result<Range<i64>> {
        let start = exact(self.0.inverse(whole(range.start)?))?.ceil();
        let end = exact(self.0.inverse(whole(range.end)?))?.ceil();
        Ok(start.max(visible.start)..end.min(visible.end))
    }
    pub fn local(self, start: i64) -> Result<Self> {
        let origin = exact(self.0.origin.minus(whole(start)?))?;
        Ok(Self(
            Affine::new(origin, self.0.rate()).map_err(|_| "invalid layer clock")?,
        ))
    }
    pub fn content(self, p: &Value, span: i64) -> Result<Self> {
        if !p["frame_interpolation"].is_null()
            && p["frame_interpolation"]["kind"] != "FrameSampling"
        {
            return Err("unsupported frame interpolation".into());
        }
        let phase = |k: &str, name: &str| -> Result<Exact> {
            let us = whole(p[k].as_i64().ok_or("missing source bound")?)?;
            if p["source_phase"].is_null() {
                return Ok(us);
            }
            let rem = rational(&p["source_phase"][name])?;
            if rem.num() < 0 || rem.num() >= rem.den() {
                return Err("invalid source phase".into());
            }
            exact(us.plus(rem))
        };
        let start = phase("src_in_us", "in")?;
        let end = phase("src_out_us", "out")?;
        let rate = if p["time_map"].is_null() {
            Exact::ONE
        } else {
            if p["time_map"]["kind"] != "Affine" {
                return Err("unsupported time map".into());
            }
            rational(&p["time_map"]["rate"])?
        };
        let map = Affine::new(start, rate).map_err(|_| "nonpositive playback rate")?;
        if start.num() < 0
            || end.compare(start).is_le()
            || exact(map.map(whole(span - 1)?))?.compare(end).is_ge()
        {
            return Err("source window too short".into());
        }
        Ok(Self(
            map.compose(self.0)
                .map_err(|_| "clock composition overflow")?,
        ))
    }
    fn parts(self, us: i64) -> (i128, i128) {
        let origin = self.0.origin;
        let rate = self.0.rate();
        let (a, b, c, d) = (
            i128::from(origin.num()),
            i128::from(origin.den()),
            i128::from(rate.num()),
            i128::from(rate.den()),
        );
        (a * d + i128::from(us) * c * b, b * d)
    }
    pub fn validate(self, range: &Range<i64>) -> Result<Self> {
        for us in [range.start, range.end] {
            exact(self.0.map(whole(us)?))?;
            let (a, b) = (self.0.origin, self.0.rate());
            let offset = i128::from(a.num()) * i128::from(b.den());
            (i128::from(us) * i128::from(b.num()))
                .checked_mul(i128::from(a.den()))
                .and_then(|t| t.checked_add(offset))
                .ok_or("clock range overflow")?;
        }
        Ok(self)
    }
    pub fn at(self, us: i64) -> f64 {
        let (n, d) = self.parts(us);
        n as f64 / d as f64
    }
    pub fn pts(self, us: i64) -> i64 {
        let (n, d) = self.parts(us);
        n.div_euclid(d) as i64
    }
}
