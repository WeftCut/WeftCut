//! Reader-owned raster storage and immutable stage captures.
use super::*;
use std::collections::BTreeSet;
use weftcut_video::{description::AnchorFrame, validate_picture, PictureError};

type Raster = ((u32, u32), Arc<Vec<u8>>);
pub(super) type Capture = Arc<BTreeMap<U, Raster>>;

#[derive(Default)]
pub(super) struct Store {
    held: Capture,
    bytes: u64,
}

impl Store {
    pub fn supply(
        &mut self,
        s: &w::Supply,
        data: Vec<u8>,
        limit: u64,
    ) -> Result<(), w::SupplyError> {
        use w::SupplyError as E;
        let extent = (s.width, s.height);
        validate_picture(extent, data.len()).map_err(|error| match error {
            PictureError::Empty => E::Empty,
            PictureError::Extent => E::Extent,
            PictureError::Bytes => E::Bytes,
            PictureError::Length => E::Length,
            _ => unreachable!("only packed size errors"),
        })?;
        if let Some((size, _)) = self.held.get(&s.key) {
            return if *size == extent {
                Ok(())
            } else {
                Err(E::Conflict)
            };
        }
        let n = data.len() as u64;
        if n > limit - self.bytes {
            return Err(E::Full);
        }
        self.bytes += n;
        Arc::make_mut(&mut self.held).insert(s.key, (extent, Arc::new(data)));
        Ok(())
    }

    pub fn retain(&mut self, keys: Vec<U>) {
        let keep: BTreeSet<_> = keys.into_iter().collect();
        Arc::make_mut(&mut self.held).retain(|key, (_, data)| {
            if keep.contains(key) {
                return true;
            }
            self.bytes -= data.len() as u64;
            false
        });
    }

    pub fn capture(&self) -> Capture {
        self.held.clone()
    }
}

pub(super) fn frame(f: w::AnchorFrame) -> AnchorFrame {
    let number = |n: serde_json::Number| n.as_f64().expect("finite wire number");
    AnchorFrame {
        origin: [number(f.x), number(f.y)],
        size: [number(f.width), number(f.height)],
    }
}

#[test]
fn supplied_store_and_stage_share_the_read_allocation_until_both_drop_it() {
    let mut store = Store::default();
    let spec = w::Supply {
        key: U(0),
        width: 1,
        height: 1,
    };
    let missing = store.capture();
    assert_eq!(
        store.supply(&spec, vec![0; 4], 0),
        Err(w::SupplyError::Full)
    );
    let bytes = vec![1, 2, 3, 4];
    let address = bytes.as_ptr();
    store.supply(&spec, bytes, 4).unwrap();
    assert!(missing.is_empty());
    let capture = store.capture();
    let pixels = &capture[&spec.key].1;
    assert_eq!(pixels.as_ptr(), address);
    let weak = Arc::downgrade(pixels);
    store.supply(&spec, vec![0; 4], 4).unwrap();
    assert!(Arc::ptr_eq(pixels, &store.held[&spec.key].1));
    store.retain(vec![]);
    assert_eq!(store.bytes, 0);
    assert!(store.capture().is_empty());
    assert_eq!(pixels.as_slice(), [1, 2, 3, 4]);
    drop(capture);
    assert!(weak.upgrade().is_none());
}
