//! The producer and reader share pending replies and immutable raster allocations.
use super::*;
use weftcut_video::{description::AnchorFrame, validate_picture};

type Extent = (u32, u32);
type Pixels = Arc<Vec<u8>>;

pub(super) struct Source {
    pub layer: String,
    pub stored: Option<Arc<Stored>>,
}

#[derive(PartialEq, Eq)]
pub(super) struct Stored {
    pub extent: Extent,
    pub directory: std::path::PathBuf,
}

pub(super) type Sources = BTreeMap<u64, Source>;

#[derive(Clone)]
struct ReadFrame {
    layer: String,
    source: Arc<Stored>,
    demand: e::PictureDemand,
}

impl ReadFrame {
    fn read(&self, cancelled: impl Fn() -> bool) -> io::Result<Vec<u8>> {
        let id = self.demand.id;
        let file = std::fs::File::open(self.source.directory.join(format!("{}.wfrm", id.frame)))?;
        weftcut_motif_frame::read_scaled(file, self.demand.logical, id.divisor.into(), cancelled)
    }
}

type Wake = std::sync::mpsc::SyncSender<()>;

// The channel carries only a wake. The map of live replies is the queue,
// so withdrawing a reply also removes all work behind an in-flight read.
fn read_frames(
    shared: Arc<Mutex<Store>>,
    wake: std::sync::mpsc::Receiver<()>,
    limit: u64,
    #[cfg(test)] probe: Probe,
) {
    while wake.recv().is_ok() {
        loop {
            let Some((request, read)) = recover(shared.lock())
                .reads
                .iter()
                // A backwards seek can put a new draw ahead of live prefetches.
                .min_by_key(|(_, (job, _))| job.demand.first_use)
                .map(|(&id, (r, _))| (id, r.clone()))
            else {
                break;
            };
            let id = read.demand.id;
            #[cfg(test)]
            probe(Point::Reading(id.frame));
            let result = read.read(|| !recover(shared.lock()).reads.contains_key(&request));
            let mut store = recover(shared.lock());
            let Some((_, reply)) = store.reads.remove(&request) else {
                continue;
            };
            let answer = result
                .map_err(|_| format!("absent layer {} frame {}", read.layer, id.frame))
                .and_then(|data| {
                    store.insert(
                        id,
                        read.demand.extent,
                        request,
                        data,
                        limit,
                        Some(read.source),
                    )
                });
            #[cfg(test)]
            probe(Point::Stored(store.bytes));
            let _ = reply.answer(answer);
        }
    }
}

struct Raster {
    stored: Option<Arc<Stored>>,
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
    held: BTreeMap<e::PictureId, Raster>,
    reads: BTreeMap<U, (ReadFrame, e::PictureReply)>,
    wake: Option<Wake>,
    bytes: u64,
    waiting: BTreeMap<U, Pending>,
    #[cfg(test)]
    allocations: Vec<std::sync::Weak<Vec<u8>>>,
}

impl Store {
    pub(super) fn conflicts(&self, key: u64, source: &Source) -> bool {
        self.held
            .range(e::PictureId::from(key)..)
            .next()
            .is_some_and(|(id, rows)| id.key == key && rows.stored != source.stored)
    }

    fn get(
        &mut self,
        key: e::PictureId,
        extent: Extent,
        used: U,
    ) -> Option<Result<Pixels, String>> {
        let raster = self.held.get_mut(&key)?;
        if raster.extent != extent {
            return Some(Err("conflict".into()));
        }
        raster.used = raster.used.max(used);
        Some(Ok(raster.pixels.clone()))
    }

    fn insert(
        &mut self,
        key: e::PictureId,
        extent: Extent,
        used: U,
        data: Vec<u8>,
        limit: u64,
        stored: Option<Arc<Stored>>,
    ) -> Result<Pixels, String> {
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
                    stored,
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
        let (scope, source) = {
            let mut book = self.lock();
            let attempt = book
                .attempts()
                .find(|a| a.handle.id == demand.session)
                .unwrap();
            (
                attempt.scope,
                attempt
                    .sources
                    .get(&demand.id.key)
                    .and_then(|s| s.stored.clone().map(|v| (s.layer.clone(), v))),
            )
        };
        let request = U(reply.id().get());
        let key = U(demand.id.key);
        let extent = demand.extent;
        let mut store = recover(self.pictures.lock());
        if let Some(answer) = store.get(demand.id, extent, request) {
            let _ = reply.answer(answer);
            return;
        }
        if let Some((layer, source)) = source {
            if store.wake.is_none() {
                let (tx, rx) = std::sync::mpsc::sync_channel(1);
                let shared = self.pictures.clone();
                let limit = self.config.store_bytes;
                #[cfg(test)]
                let probe = self.probe.clone();
                if thread::Builder::new()
                    .spawn(move || {
                        read_frames(
                            shared,
                            rx,
                            limit,
                            #[cfg(test)]
                            probe,
                        )
                    })
                    .is_err()
                {
                    let _ = reply.answer(Err(format!(
                        "reader unavailable for layer {} frame {}",
                        layer, demand.id.frame
                    )));
                    return;
                }
                store.wake = Some(tx);
            }
            store.reads.insert(
                request,
                (
                    ReadFrame {
                        layer,
                        source,
                        demand,
                    },
                    reply,
                ),
            );
            #[cfg(test)]
            (self.probe)(Point::Queued(demand.id.frame));
            let _ = store.wake.as_ref().unwrap().try_send(());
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

    pub(super) fn stop_reads(&self) {
        recover(self.pictures.lock()).wake.take();
    }

    pub(super) fn withdraw_picture(&self, id: U) {
        let mut store = recover(self.pictures.lock());
        if store.reads.remove(&id).is_some() {
            return;
        }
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
            validate_picture(q.extent, data.len())
                .map_err(|_| "length".to_owned())
                .and_then(|()| {
                    store.insert(
                        q.key.0.into(),
                        q.extent,
                        q.used,
                        data,
                        self.config.store_bytes,
                        None,
                    )
                })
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
    let rows = store
        .insert(1.into(), (2, 1), U(3), data, 12, None)
        .unwrap();
    assert_eq!(address, rows.as_ptr());
    let weak = Arc::downgrade(&rows);
    let same = store
        .insert(1.into(), (2, 1), U(1), vec![2; 8], 12, None)
        .unwrap();
    assert!(Arc::ptr_eq(&same, &rows));
    drop(same);
    assert_eq!(
        store.insert(1.into(), (1, 2), U(4), vec![0; 8], 12, None),
        Err("conflict".into())
    );
    store
        .insert(2.into(), (2, 1), U(2), vec![0; 8], 12, None)
        .unwrap();
    assert!(store.held.contains_key(&1.into()));
    store
        .insert(3.into(), (1, 1), U(4), vec![0; 4], 12, None)
        .unwrap();
    store
        .insert(4.into(), (3, 1), U(5), vec![0; 12], 12, None)
        .unwrap();
    let large = store
        .insert(5.into(), (4, 1), U(6), vec![5; 16], 12, None)
        .unwrap();
    assert_eq!(large.as_slice(), [5; 16]);
    assert_eq!(store.bytes, 12);
    assert_eq!(store.held.keys().copied().collect::<Vec<_>>(), [4.into()]);
    assert_eq!(rows.as_slice(), [1; 8]);
    drop(rows);
    assert!(weak.upgrade().is_none());
}
