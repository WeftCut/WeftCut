//! The producer and reader share pending replies and immutable raster allocations.
use super::*;
use weftcut_video::{description::AnchorFrame, validate_picture};

type Extent = (u32, u32);
type Pixels = Arc<Vec<u8>>;

struct Raster {
    extent: Extent,
    pixels: Pixels,
    used: U,
}

struct Pending {
    key: U,
    extent: Extent,
    owner: w::Scope,
    used: U,
    waiters: BTreeMap<U, (w::Scope, e::PictureReply)>,
}

#[derive(Default)]
pub(super) struct Store {
    held: BTreeMap<U, Raster>,
    bytes: u64,
    waiting: BTreeMap<U, Pending>,
    #[cfg(test)]
    allocations: Vec<std::sync::Weak<Vec<u8>>>,
}

impl Store {
    fn get(&mut self, key: U, extent: Extent, used: U) -> Option<Result<Pixels, String>> {
        let raster = self.held.get_mut(&key)?;
        if raster.extent != extent {
            return Some(Err("conflict".into()));
        }
        raster.used = raster.used.max(used);
        Some(Ok(raster.pixels.clone()))
    }

    fn insert(
        &mut self,
        key: U,
        extent: Extent,
        used: U,
        data: Vec<u8>,
        limit: u64,
    ) -> Result<Pixels, String> {
        validate_picture(extent, data.len()).map_err(|_| "length")?;
        if let Some(hit) = self.get(key, extent, used) {
            return hit;
        }
        let pixels = Arc::new(data);
        #[cfg(test)]
        self.allocations.push(Arc::downgrade(&pixels));
        let size = pixels.len() as u64;
        if size <= limit {
            self.bytes += size;
            self.held.insert(
                key,
                Raster {
                    pixels: pixels.clone(),
                    extent,
                    used,
                },
            );
            // Admission IDs order requests even when page answers arrive out of order.
            while self.bytes > limit {
                let oldest = *self.held.iter().min_by_key(|(_, r)| r.used).unwrap().0;
                self.bytes -= self.held.remove(&oldest).unwrap().pixels.len() as u64;
            }
        }
        Ok(pixels)
    }
}

impl Desk {
    pub(super) fn request_picture(&self, demand: e::PictureDemand, reply: e::PictureReply) {
        // submit holds the book lock from stage through candidate installation.
        // On this producer, ready moves the attempt to active and ended removes
        // it only after the engine has finished issuing picture demands.
        let scope = self
            .lock()
            .attempts()
            .find(|a| a.handle.id == demand.session)
            .unwrap()
            .scope;
        let request = U(reply.id().get());
        let key = U(demand.key);
        let extent = demand.extent;
        let mut store = recover(self.pictures.lock());
        if let Some(answer) = store.get(key, extent, request) {
            let _ = reply.answer(answer);
            return;
        }
        if let Some(q) = store
            .waiting
            .values_mut()
            .find(|q| q.key == key && q.extent == extent)
        {
            q.used = request;
            #[cfg(test)]
            (self.probe)(Point::Joined);
            q.waiters.insert(request, (scope, reply));
            return;
        }
        store.waiting.insert(
            request,
            Pending {
                key,
                extent,
                owner: scope,
                used: request,
                waiters: BTreeMap::from([(request, (scope, reply))]),
            },
        );
        let _ = self.send(w::PictureRequest {
            request,
            scope,
            key,
            width: extent.0,
            height: extent.1,
        });
    }

    pub(super) fn withdraw_picture(&self, id: U) {
        let mut store = recover(self.pictures.lock());
        // The reader may already have attempted to fill the closed cell.
        let Some((&request, q)) = store
            .waiting
            .iter_mut()
            .find(|(_, q)| q.waiters.contains_key(&id))
        else {
            return;
        };
        q.waiters.remove(&id);
        let scope = q.owner;
        if let Some(&(remaining, _)) = q.waiters.values().next() {
            if remaining != scope {
                q.owner = remaining;
                let _ = self.send(w::PictureOwner {
                    request,
                    scope: remaining,
                });
            }
        } else {
            store.waiting.remove(&request);
            let _ = self.send(w::Withdrawn {
                scope,
                request,
                kind: w::Question::Picture,
            });
        }
    }

    pub(super) fn picture_answer(&self, a: w::PictureAnswer, data: Vec<u8>) {
        let mut store = recover(self.pictures.lock());
        let request = a.request;
        let _ = self.send(w::PictureReceived { request });
        let Some(q) = store.waiting.remove(&request) else {
            return;
        };
        let answer = if let Some(reason) = a.reason {
            Err(reason)
        } else if (a.width, a.height) != q.extent {
            Err("extent".into())
        } else {
            store.insert(q.key, q.extent, q.used, data, self.config.store_bytes)
        };
        #[cfg(test)]
        {
            store.allocations.retain(|p| p.strong_count() != 0);
            let live = store
                .allocations
                .iter()
                .filter_map(std::sync::Weak::upgrade);
            (self.probe)(Point::PackedBytes(live.map(|p| p.len() as u64).sum()));
        }
        for (_, reply) in q.waiters.into_values() {
            let _ = reply.answer(answer.clone());
        }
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
fn cache_orders_by_demand_shares_the_read_allocation_and_releases_evictions() {
    let mut store = Store::default();
    let data = vec![1; 8];
    let address = data.as_ptr();
    let rows = store.insert(U(1), (2, 1), U(3), data, 12).unwrap();
    assert_eq!(address, rows.as_ptr());
    let weak = Arc::downgrade(&rows);
    let same = store.insert(U(1), (2, 1), U(1), vec![2; 8], 12).unwrap();
    assert!(Arc::ptr_eq(&same, &rows));
    drop(same);
    assert_eq!(
        store.insert(U(1), (1, 2), U(4), vec![0; 8], 12),
        Err("conflict".into())
    );
    store.insert(U(2), (2, 1), U(2), vec![0; 8], 12).unwrap();
    assert!(store.held.contains_key(&U(1)));
    store.insert(U(3), (1, 1), U(4), vec![0; 4], 12).unwrap();
    store.insert(U(4), (3, 1), U(5), vec![0; 12], 12).unwrap();
    let large = store.insert(U(5), (4, 1), U(6), vec![5; 16], 12).unwrap();
    assert_eq!(large.as_slice(), [5; 16]);
    assert_eq!(store.bytes, 12);
    assert_eq!(store.held.keys().copied().collect::<Vec<_>>(), [U(4)]);
    assert_eq!(rows.as_slice(), [1; 8]);
    drop(rows);
    assert!(weak.upgrade().is_none());
}
