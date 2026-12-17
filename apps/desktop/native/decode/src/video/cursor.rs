use crate::preview_gpu::gop::{
    fold_key_interval, resync_threshold_us, MIN_RESYNC_US, SEEK_FORWARD_THRESHOLD_US,
};
use std::collections::VecDeque;
pub(super) struct Cursor {
    recent_keys: VecDeque<i64>,
    last_key: Option<i64>,
    interval: i64,
}

impl Cursor {
    pub fn new() -> Self {
        Self {
            recent_keys: VecDeque::new(),
            last_key: None,
            interval: SEEK_FORWARD_THRESHOLD_US,
        }
    }

    pub fn reset(&mut self) {
        self.last_key = None;
    }

    pub fn key(&mut self, pts: i64) {
        // A gap across a seek says nothing about consecutive keyframes.
        if let Some(prev) = self.last_key {
            self.interval = fold_key_interval(self.interval, prev, pts);
        }
        self.last_key = Some(pts);
        if !self.recent_keys.contains(&pts) {
            if self.recent_keys.len() == 16 {
                self.recent_keys.pop_front();
            }
            self.recent_keys.push_back(pts);
        }
    }

    pub fn seek(&self, selected: i64, next: Option<i64>, target: i64) -> bool {
        if target < selected {
            return true;
        }
        let Some(frontier) = next else {
            return false;
        };
        let gap = target.saturating_sub(frontier);
        gap > resync_threshold_us(self.interval)
            || (gap > MIN_RESYNC_US
                && self
                    .recent_keys
                    .iter()
                    .any(|&pts| pts > frontier && pts <= target))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn seek_cost_depends_on_the_source_and_decode_frontier() {
        let mut cursor = Cursor::new();
        assert!(cursor.seek(20, Some(40), 19));
        assert!(!cursor.seek(20, Some(40), 25));
        assert!(!cursor.seek(20, None, 2_000_000));
        assert!(!cursor.seek(20, Some(40), 800_000));
        cursor.key(700_000);
        cursor.reset();
        assert!(cursor.seek(20, Some(40), 800_000));
        assert!(!cursor.seek(20, Some(40), 600_000));
        cursor.key(9_000_000);
        assert!(cursor.seek(20, Some(40), 1_100_000 + 9_000_000));
        assert!(cursor.seek(9_000_000, Some(9_000_040), 10_100_000));
        cursor.key(12_000_000);
        assert!(!cursor.seek(12_000_000, Some(12_000_040), 13_100_000));
    }
}
