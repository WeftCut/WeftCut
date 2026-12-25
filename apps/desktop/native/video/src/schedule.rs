use std::ops::Range;

// Every scheduled window has a compact index, including transition captures.
type Window = u16;
/// Number of layer and transition windows addressable in one expanded scene.
pub const MAX_SCHEDULED_WINDOWS: usize = Window::MAX as usize + 1;

pub(super) struct Layout {
    pub slots: Vec<usize>,
    pub largest: Vec<usize>,
    pub first: usize,
}

// Half-open intervals let a cut hand its slot to the next clip. A new
// slot is needed only when every existing slot is simultaneously visible.
pub(super) fn layout<T: Eq>(inputs: &[(Range<i64>, T, u64)]) -> Option<Layout> {
    grouped(inputs, |_| ())
}

pub(super) fn grouped<T: Eq, K: Eq>(
    inputs: &[(Range<i64>, T, u64)],
    group: impl Fn(usize) -> K,
) -> Option<Layout> {
    let mut order: Vec<Window> = (0..inputs.len())
        .map(Window::try_from)
        .collect::<Result<_, _>>()
        .ok()?;
    order.sort_by_key(|&i| inputs[usize::from(i)].0.start);
    let first = usize::from(*order.first()?);
    let mut slots = vec![0; inputs.len()];
    let mut last: Vec<usize> = Vec::new();
    let mut largest: Vec<usize> = Vec::new();
    for i in order.into_iter().map(usize::from) {
        let (range, source, area) = &inputs[i];
        if range.is_empty() || *area == 0 {
            return None;
        }
        let free = last
            .iter()
            .enumerate()
            .filter(|&(_, &j)| inputs[j].0.end <= range.start && group(i) == group(j))
            .min_by_key(|&(slot, &j)| {
                (
                    &inputs[j].1 != source,
                    area.abs_diff(inputs[largest[slot]].2),
                )
            })
            .map(|(slot, _)| slot);
        slots[i] = if let Some(slot) = free {
            last[slot] = i;
            if *area > inputs[largest[slot]].2 {
                largest[slot] = i;
            }
            slot
        } else {
            last.push(i);
            largest.push(i);
            last.len().checked_sub(1)?
        };
    }
    Some(Layout {
        slots,
        largest,
        first,
    })
}

// Negative changes sort first so a cut releases storage before acquiring it.
pub(super) fn peak(mut events: Vec<(u64, i64)>) -> u64 {
    events.sort_unstable();
    let mut held = 0;
    let mut peak = 0;
    for (_, delta) in events {
        held += delta;
        peak = peak.max(held);
    }
    peak as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_reuse_capacity_but_overlapping_cursors_never_alias() {
        let plan = layout(&[(5..10, "a", 30), (0..10, "a", 20), (0..5, "a", 10)]).unwrap();
        assert_eq!(plan.first, 1);
        assert_eq!(plan.slots[0], plan.slots[2]);
        assert_ne!(plan.slots[0], plan.slots[1]);
        assert_eq!(plan.largest.len(), 2);
        assert_eq!(plan.largest[plan.slots[0]], 0);
        assert!(layout(&[(5..5, "a", 1)]).is_none());
    }

    #[test]
    fn prefer_compatible_retained_stream_within_peak() {
        let plan = layout(&[(0..2, "a", 1), (1..2, "b", 2), (3..4, "b", 1)]).unwrap();
        assert_eq!(plan.slots[1], plan.slots[2]);
        assert_eq!(plan.largest[plan.slots[2]], 1);
    }
}
