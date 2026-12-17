use std::ops::Range;

pub(super) struct Layout {
    pub slots: Vec<usize>,
    pub largest: Vec<usize>,
    pub first: usize,
}

// Half-open intervals let a cut hand its slot to the next clip. A new
// slot is needed only when every existing slot is simultaneously visible.
pub(super) fn layout<T: Eq>(inputs: &[(Range<i64>, T, u64)]) -> Option<Layout> {
    let mut order: Vec<_> = (0..inputs.len()).collect();
    order.sort_by_key(|&i| inputs[i].0.start);
    let first = *order.first()?;
    let mut slots = vec![0; inputs.len()];
    let mut last: Vec<usize> = Vec::new();
    let mut largest: Vec<usize> = Vec::new();
    for i in order {
        let (range, source, area) = &inputs[i];
        if range.is_empty() || *area == 0 {
            return None;
        }
        let free = last
            .iter()
            .enumerate()
            .filter(|&(_, &j)| inputs[j].0.end <= range.start)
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
            last.len() - 1
        };
    }
    Some(Layout {
        slots,
        largest,
        first,
    })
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
