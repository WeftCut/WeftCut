//! Each placement maps the root clock directly into a layer or source.
//! Keep fractions across Group boundaries until selection of an integer PTS.
use crate::description::ContentTime;
use std::ops::Range;
use weftcut_eval::time_mapping::{Affine, Error, Exact};

type Result<T> = std::result::Result<T, String>;
fn exact(r: std::result::Result<Exact, Error>) -> Result<Exact> {
    r.map_err(|e| format!("invalid mapping: {e:?}"))
}
fn whole(t: i64) -> Result<Exact> {
    exact(Exact::new(t, 1))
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
    pub fn content(self, time: &ContentTime, span: i64) -> Result<Self> {
        let map =
            Affine::new(time.source_in, time.rate).map_err(|_| "nonpositive playback rate")?;
        if time.source_in.num() < 0
            || time.source_out.compare(time.source_in).is_le()
            || exact(map.map(whole(span - 1)?))?
                .compare(time.source_out)
                .is_ge()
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
