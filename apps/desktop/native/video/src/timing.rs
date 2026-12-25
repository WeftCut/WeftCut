//! Positive affine clocks anchored at the first visible root microsecond.
//! Projection and source selection keep exact fractions across Groups.

use crate::description::{ContentTime, Exact};
use std::{cmp::Ordering, ops::Range};
use weftcut_playback::Grid;

/// The clock evaluator accepts at most this many nested composition frames,
/// including the root. This also bounds the render and drop stacks.
pub const MAX_CLOCK_DEPTH: usize = 64;

// Little-endian base 2^64. A placement contributes at most two 53-bit
// denominators. Rebasing at a visible instant keeps every term nonnegative.
#[derive(Clone)]
struct Natural(Vec<u64>);

impl Natural {
    fn digit(&self, i: usize) -> u64 {
        self.0.get(i).copied().unwrap_or(0)
    }

    // One multiply-add fits even at the limb maxima:
    // (B-1)^2 + (B-1) + (B-1) = B^2-1. The low limb and carry are disjoint.
    fn product<'a>(
        &'a self,
        multiplier: u64,
        add: &'a Self,
        n: usize,
    ) -> impl Iterator<Item = u64> + 'a {
        let mut carry = 0;
        (0..=n).map(move |i| {
            let (digit, next) = self
                .digit(i)
                .carrying_mul_add(multiplier, add.digit(i), carry);
            carry = next;
            digit
        })
    }

    fn trimmed(mut digits: Vec<u64>) -> Self {
        while digits.last() == Some(&0) {
            digits.pop();
        }
        Self(digits)
    }
    fn times_plus(&self, k: u64, add: &Self) -> Self {
        let n = self.0.len().max(add.0.len());
        Self::trimmed(self.product(k, add, n).collect())
    }
    fn times(&self, k: u64) -> Self {
        self.times_plus(k, &Self(vec![]))
    }
    fn minus(mut self, other: &Self) -> Result<Self, String> {
        let mut borrow = false;
        for (i, d) in self.0.iter_mut().enumerate() {
            (*d, borrow) = d.borrowing_sub(other.digit(i), borrow);
        }
        if borrow || self.0.len() < other.0.len() {
            return Err("negative local time".into());
        }
        Ok(Self::trimmed(self.0))
    }
    fn compare(&self, rhs: &Self) -> Ordering {
        self.0
            .len()
            .cmp(&rhs.0.len())
            .then_with(|| self.0.iter().rev().cmp(rhs.0.iter().rev()))
    }
}

/// Every root time evaluated by this clock must be at or after `base`.
/// Earlier times would be mirrored by the unsigned distance. Projection
/// searches only the inherited visible interval. Its first instant anchors
/// `local`, and `content` checks a frame inside that projection. At render
/// time `Clip::at_frame` and the layer loop test the projected interval,
/// and transition draws require both participants and the capture window.
pub(crate) struct Clock {
    base: i64,
    origin: Natural,
    step: Natural,
    den: Natural,
}

impl Clock {
    pub fn root() -> Self {
        Self {
            base: 0,
            origin: Natural(vec![]),
            step: Natural(vec![1]),
            den: Natural(vec![1]),
        }
    }
    fn numerator(&self, us: i64) -> Natural {
        self.step.times_plus(us.abs_diff(self.base), &self.origin)
    }
    // Compare without a division or a temporary allocation, including when
    // the composed rate has more digits than a machine word.
    fn reaches(&self, us: i64, bound: u64) -> bool {
        let n = self
            .origin
            .0
            .len()
            .max(self.step.0.len())
            .max(self.den.0.len());
        self.step
            .product(us.abs_diff(self.base), &self.origin, n)
            .zip(self.den.product(bound, &Natural(vec![]), n))
            .fold(Ordering::Equal, |order, (a, b)| a.cmp(&b).then(order))
            .is_ge()
    }
    pub fn project(&self, range: Range<i64>, visible: &Range<i64>) -> Range<i64> {
        let boundary = |t: i64| {
            let mut lo = visible.start;
            let mut hi = visible.end;
            while lo < hi {
                let mid = lo.midpoint(hi);
                if self.reaches(mid, t.unsigned_abs()) {
                    hi = mid;
                } else {
                    lo = mid.checked_add(1).unwrap_or(hi);
                }
            }
            lo
        };
        boundary(range.start)..boundary(range.end)
    }

    pub fn local(&self, start: i64, base: i64) -> Result<Self, String> {
        Ok(Self {
            base,
            origin: self
                .numerator(base)
                .minus(&self.den.times(start.unsigned_abs()))?,
            step: self.step.clone(),
            den: self.den.clone(),
        })
    }

    fn affine(&self, a: u64, b: u64, rate: Exact) -> Self {
        let (p, q) = (rate.num().unsigned_abs(), rate.den().unsigned_abs());
        let common = self.den.times(q);
        Self {
            base: self.base,
            origin: self.origin.times(p).times_plus(b, &common.times(a)),
            step: self.step.times(p).times(b),
            den: common.times(b),
        }
    }

    // The placement interval guarantees nonnegative local time. Leave the
    // signed whole part outside the unsigned clock until after division.
    pub fn sequence(&self, start: Exact, rate: Exact) -> Self {
        self.affine(
            start.num().rem_euclid(start.den()) as u64,
            start.den() as u64,
            rate,
        )
    }

    pub fn content(
        &self,
        time: &ContentTime,
        interval: &Range<i64>,
        grid: Grid,
    ) -> Result<Self, String> {
        let mapped = self.affine(
            time.source_in.num().unsigned_abs(),
            time.source_in.den().unsigned_abs(),
            time.rate,
        );
        // Projection already enforces the lower bound. Rates are positive,
        // so only the last reachable frame can invalidate the upper bound.
        if let Some(last) = last_visible(grid, interval) {
            let out = time.source_out;
            if mapped
                .numerator(last)
                .times(out.den().unsigned_abs())
                .compare(&mapped.den.times(out.num().unsigned_abs()))
                .is_ge()
            {
                return Err(format!("source window excludes root frame {last}"));
            }
        }
        Ok(mapped)
    }
    pub fn at(&self, us: i64) -> f64 {
        // A visible local time fits i64, so its numerator needs at most
        // one more limb than its denominator. Normalize both together.
        let n = self.den.0.len();
        let radix = 18446744073709551616.;
        let (num, den) = self
            .step
            .product(us.abs_diff(self.base), &self.origin, n)
            .enumerate()
            .fold((0., 0.), |(a, b), (i, d)| {
                (a / radix + d as f64, b / radix + self.den.digit(i) as f64)
            });
        num / den
    }
    pub fn pts(&self, us: i64) -> Option<i64> {
        i64::try_from(self.whole(us)).ok()
    }

    pub fn whole(&self, us: i64) -> u128 {
        if self.origin.0.len() <= 1 && self.step.0.len() <= 1 && self.den.0.len() == 1 {
            let n = u128::from(us.abs_diff(self.base)) * u128::from(self.step.digit(0))
                + u128::from(self.origin.digit(0));
            return n / u128::from(self.den.digit(0));
        }
        // A visible local time fits 63 bits. A final sequence rate can
        // contribute another 53. Divide wide fractions one limb at a time.
        let n = self.numerator(us);
        let limb = |numerator: &Natural, unit: &Natural| {
            let len = numerator.0.len().max(unit.0.len());
            let mut lo = 0u128;
            let mut hi = 1u128 << 64;
            while lo + 1 < hi {
                let mid = lo.midpoint(hi);
                let order = unit
                    .product(mid as u64, &Natural(vec![]), len)
                    .enumerate()
                    .fold(Ordering::Equal, |order, (i, a)| {
                        a.cmp(&numerator.digit(i)).then(order)
                    });
                if order.is_gt() {
                    hi = mid;
                } else {
                    lo = mid;
                }
            }
            lo
        };
        let mut upper = self.den.clone();
        upper.0.insert(0, 0);
        if n.compare(&upper).is_lt() {
            return limb(&n, &self.den);
        }
        let high = limb(&n, &upper);
        let remainder = n.minus(&upper.times(high as u64)).expect("quotient fits");
        (high << 64) | limb(&remainder, &self.den)
    }
}

fn last_visible(grid: Grid, interval: &Range<i64>) -> Option<i64> {
    let last = grid.frame(grid.lower_bound(interval.end).checked_sub(1)?)?;
    interval
        .contains(&last.position_us)
        .then_some(last.position_us)
}

pub(crate) fn sample(grid: Grid, us: i64) -> Option<i64> {
    (0..grid.duration_us())
        .contains(&us)
        .then(|| grid.nearest(us).position_us)
}

#[cfg(test)]
#[path = "../tests/internal/natural.rs"]
mod tests;
