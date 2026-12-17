//! A socket's outgoing queue: one stream per peer, served in rotation, so a busy peer can't starve the
//! others, and the busiest stream is the one trimmed when space runs out.

use super::*;

/// A message on its way, with what it's charged.
pub(crate) type Queued = (Message, Charge);

/// One peer's waiting messages and their trimmable bytes.
pub(crate) struct PeerQueue<T> {
    pub(crate) bytes: usize,
    pub(crate) items: VecDeque<(usize, T)>,
}

/// Every peer's stream, and whose rotation is next.
pub(crate) struct FairQueue<T> {
    pub(crate) closed: bool,
    pub(crate) rotation: VecDeque<Uuid>,
    pub(crate) by_peer: HashMap<Uuid, PeerQueue<T>>,
}

impl<T> Default for FairQueue<T> {
    fn default() -> Self {
        Self { closed: false, rotation: VecDeque::new(), by_peer: HashMap::new() }
    }
}

impl<T> FairQueue<T> {
    /// Queues an item for `peer`; `cost` is how much of it may be shed (0: never). False once closed.
    pub(crate) fn push(&mut self, peer: Uuid, item: T, cost: usize) -> bool {
        if self.closed {
            return false;
        }
        let stream = self.by_peer.entry(peer).or_insert_with(|| PeerQueue { bytes: 0, items: VecDeque::new() });
        if stream.items.is_empty() {
            self.rotation.push_back(peer);
        }
        stream.items.push_back((cost, item));
        stream.bytes += cost;
        true
    }

    /// The next item, taking peers in rotation.
    pub(crate) fn pop(&mut self) -> Option<(usize, T)> {
        let peer = self.rotation.pop_front()?;
        let stream = self.by_peer.get_mut(&peer)?;
        let next = stream.items.pop_front();
        if let Some((cost, _)) = &next {
            stream.bytes -= cost;
        }
        if stream.items.is_empty() {
            self.by_peer.remove(&peer);
        } else {
            self.rotation.push_back(peer);
        }
        next
    }

    pub(crate) fn bytes(&self, peer: &Uuid) -> usize {
        self.by_peer.get(peer).map_or(0, |stream| stream.bytes)
    }

    /// The stream with the most trimmable bytes, other than `except`.
    pub(crate) fn largest(&self, except: Option<Uuid>) -> Option<(Uuid, usize)> {
        self.by_peer.iter().filter(|&(peer, stream)| stream.bytes > 0 && except != Some(*peer)).map(|(peer, stream)| (*peer, stream.bytes)).max_by_key(|&(_, bytes)| bytes)
    }

    /// Drops the oldest trimmable items of `peer` until about `target` bytes are freed; items that
    /// can't be shed stay in order. Returns what was freed.
    pub(crate) fn trim_peer(&mut self, peer: Uuid, target: usize) -> usize {
        let Some(stream) = self.by_peer.get_mut(&peer) else { return 0 };
        let mut keep = Vec::new();
        let mut freed = 0;
        while freed < target && stream.bytes > 0 {
            let Some((cost, item)) = stream.items.pop_front() else { break };
            if cost == 0 {
                keep.push((cost, item));
                continue;
            }
            freed += cost;
            stream.bytes -= cost;
        }
        while let Some(item) = keep.pop() {
            stream.items.push_front(item);
        }
        if stream.items.is_empty() {
            self.by_peer.remove(&peer);
            self.rotation.retain(|waiting| *waiting != peer);
        }
        freed
    }

    /// Drops everything and accepts nothing more.
    pub(crate) fn close(&mut self) {
        self.closed = true;
        self.by_peer.clear();
        self.rotation.clear();
    }
}

/// How much of a queued message may be shed: all of a routed binary frame, none of anything else.
pub(crate) fn cost_of_frame(item: &Queued) -> usize {
    let routed_frame = item.1.budget == MemoryBudget::Routed && matches!(item.0, Message::Binary(_));
    if routed_frame { item.1.cost } else { 0 }
}

/// A socket's queue of peer messages, with what the writer and the relay need to manage it.
pub(crate) struct Channels {
    pub(crate) streams: Mutex<FairQueue<Queued>>,
    /// Bytes that could be shed right now.
    pub(crate) trimmable: AtomicUsize,
    /// Something was queued.
    pub(crate) ready: Notify,
    /// The socket may have gained or lost a reason to stay open.
    pub(crate) activity: Notify,
    pub(crate) gauge: Arc<Meter>,
    pub(crate) stopped: AtomicBool,
    /// Tells the writer to stop at once.
    pub(crate) stop: Notify,
    pub(crate) spot: Arc<Spot>,
    pub(crate) opened: Instant,
    /// When the peer last sent something, in ms after `opened`.
    pub(crate) heard: AtomicU64,
    pub(crate) rank_stale: Arc<AtomicBool>,
}

impl Channels {
    pub(crate) fn streams(&self) -> std::sync::MutexGuard<'_, FairQueue<Queued>> {
        self.streams.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn queue(&self, peer: Uuid, item: Queued) -> bool {
        let cost = cost_of_frame(&item);
        let queued = self.streams().push(peer, item, cost);
        // The first trimmable bytes put this queue into the next ranking.
        if queued && self.trimmable.fetch_add(cost, Ordering::AcqRel) == 0 {
            self.rank_stale.store(true, Ordering::Release);
        }
        queued
    }

    pub(crate) fn pop(&self) -> Option<Queued> {
        let (cost, item) = self.streams().pop()?;
        self.trimmable.fetch_sub(cost, Ordering::AcqRel);
        Some(item)
    }

    /// Sheds about `target` bytes, always from whichever stream is largest at the time.
    pub(crate) fn shed(&self, target: usize) -> usize {
        let mut streams = self.streams();
        let mut freed = 0;
        while freed < target {
            let Some((peer, _)) = streams.largest(None) else { break };
            freed += streams.trim_peer(peer, target - freed);
        }
        self.trimmable.fetch_sub(freed, Ordering::AcqRel);
        freed
    }

    /// Makes room for `cost` bytes from `peer` by shedding another peer's stream, but only one that
    /// would still be bigger than `peer`'s after the new message.
    pub(crate) fn shed_for(&self, peer: Uuid, cost: usize) -> bool {
        let mut streams = self.streams();
        let own = streams.bytes(&peer);
        match streams.largest(Some(peer)) {
            Some((other, bytes)) if bytes > own + cost => {
                let freed = streams.trim_peer(other, cost);
                self.trimmable.fetch_sub(freed, Ordering::AcqRel);
                freed > 0
            }
            _ => false,
        }
    }

    pub(crate) fn close(&self) {
        self.streams().close();
        self.trimmable.store(0, Ordering::Release);
    }

    /// Ends the socket from the relay's side: its queue goes, its spot is freed, its writer stops.
    pub(crate) fn kill(&self) {
        self.stopped.store(true, Ordering::Release);
        self.close();
        self.spot.release();
        self.stop.notify_one();
    }

    /// The peer just sent something.
    pub(crate) fn hear(&self) {
        let millis = u64::try_from(self.opened.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.heard.store(millis, Ordering::Release);
    }

    pub(crate) fn silent_for(&self) -> Duration {
        let last_heard = Duration::from_millis(self.heard.load(Ordering::Acquire));
        self.opened.elapsed().saturating_sub(last_heard)
    }
}
