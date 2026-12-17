//! Memory budgets for queued messages: per socket, per address group and relay-wide, and shedding
//! the busiest by_peer when the relay-wide budget runs out.

use super::*;

/// What a socket's queued messages count against.
pub(crate) struct Meter {
    /// Bytes queued on this socket (routed frames and attributed payloads).
    pub(crate) socket: AtomicUsize,
    pub(crate) socket_limit: usize,
    /// Its address groups, widest first.
    pub(crate) groups: Vec<Arc<Group>>,
    /// The relay-wide routed total and its limit.
    pub(crate) global: Arc<AtomicUsize>,
    pub(crate) global_limit: usize,
    /// This socket's own relay messages, held to `CONTROL_QUEUE_BYTES`.
    pub(crate) control: AtomicUsize,
    pub(crate) control_total: Arc<AtomicUsize>,
}

/// A queue's standing, busiest first: each group's queued bytes from the widest down, then the
/// socket's. Addresses break ties, so the order is total.
pub(crate) type Rank = [(usize, usize); 5];
/// Queues in shedding order.
pub(crate) type Ranked = Arc<[Arc<Channels>]>;

impl Meter {
    /// Whether this queue is at least as heavy as `mine` where they differ: in the widest group they
    /// don't share, or on the socket itself if they share them all.
    pub(crate) fn outranks(&self, mine: &Meter) -> bool {
        let load = |counter: &AtomicUsize| counter.load(Ordering::Acquire);
        let parting = self.groups.iter().zip(&mine.groups).find(|(theirs, ours)| !Arc::ptr_eq(theirs, ours));
        match parting {
            Some((theirs, ours)) => load(&theirs.queued) >= load(&ours.queued),
            None => load(&self.socket) >= load(&mine.socket),
        }
    }

    pub(crate) fn rank(&self) -> Rank {
        let mut rank: Rank = [(0, 0); 5];
        for (place, group) in rank.iter_mut().zip(&self.groups) {
            *place = (group.queued.load(Ordering::Acquire), Arc::as_ptr(group) as usize);
        }
        let socket_place = self.groups.len().min(4);
        rank[socket_place] = (self.socket.load(Ordering::Acquire), std::ptr::from_ref(self) as usize);
        rank
    }

    /// Records `cost` bytes as queued under `budget`; the returned charge gives them back when dropped.
    /// The socket's (and relay-wide) share was reserved by the caller.
    pub(crate) fn charge(self: &Arc<Self>, budget: MemoryBudget, cost: usize) -> Charge {
        if budget != MemoryBudget::Relay {
            self.groups.iter().for_each(|group| _ = group.queued.fetch_add(cost, Ordering::AcqRel));
        }
        if budget != MemoryBudget::Routed {
            self.control_total.fetch_add(cost, Ordering::AcqRel);
        }
        Charge { gauge: self.clone(), budget, cost, queued_at: Instant::now() }
    }
}

/// Which budgets a queued message counts against.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemoryBudget {
    /// The relay's own message: only the control allowance.
    Relay,
    /// A pairing payload from a peer: the control allowance, the socket and its groups.
    Payload,
    /// A routed frame: the socket, its groups and the relay-wide budget.
    Routed,
}

/// Bytes counted as queued until the message is sent or dropped.
pub(crate) struct Charge {
    pub(crate) gauge: Arc<Meter>,
    pub(crate) budget: MemoryBudget,
    pub(crate) cost: usize,
    pub(crate) queued_at: Instant,
}

impl Drop for Charge {
    fn drop(&mut self) {
        let (gauge, cost) = (&self.gauge, self.cost);
        if self.budget != MemoryBudget::Relay {
            gauge.socket.fetch_sub(cost, Ordering::AcqRel);
            gauge.groups.iter().for_each(|group| _ = group.queued.fetch_sub(cost, Ordering::AcqRel));
        }
        if self.budget == MemoryBudget::Routed {
            gauge.global.fetch_sub(cost, Ordering::AcqRel);
        } else {
            gauge.control.fetch_sub(cost, Ordering::AcqRel);
            gauge.control_total.fetch_sub(cost, Ordering::AcqRel);
        }
    }
}

/// Adds `cost` to `counter` if that keeps it within `limit`.
pub(crate) fn reserve(counter: &AtomicUsize, cost: usize, limit: usize) -> bool {
    counter.try_update(Ordering::AcqRel, Ordering::Acquire, |queued| queued.checked_add(cost).filter(|total| *total <= limit)).is_ok()
}

/// Every socket's queue, and a recent ranking of them for shedding.
#[derive(Default)]
pub(crate) struct Shedder {
    pub(crate) by_peer: DashMap<Uuid, Arc<Channels>>,
    pub(crate) ranking: Mutex<Option<(Instant, Ranked)>>,
    /// A queue got its first trimmable frame since the last ranking.
    pub(crate) rank_stale: Arc<AtomicBool>,
}

impl Shedder {
    /// The by_peer with something to shed, busiest first. A ranking younger than `RANKING_REUSE` is
    /// reused unless `rebuild` asks for a fresh one.
    pub(crate) fn ranked(&self, rebuild: bool) -> Ranked {
        let mut ranking = self.ranking.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        if !rebuild && let Some((made, order)) = ranking.as_ref() && now.duration_since(*made) < RANKING_REUSE {
            return order.clone();
        }
        self.rank_stale.store(false, Ordering::Release);
        let mut entries: Vec<(Rank, Arc<Channels>)> =
            self.by_peer.iter().filter(|channels| !channels.stopped.load(Ordering::Acquire) && channels.trimmable.load(Ordering::Acquire) > 0).map(|channels| (channels.gauge.rank(), channels.clone())).collect();
        entries.sort_unstable_by_key(|(rank, _)| std::cmp::Reverse(*rank));
        let order: Ranked = entries.into_iter().map(|(_, channels)| channels).collect();
        *ranking = Some((now, order.clone()));
        order
    }

    /// Frees at least `cost` relay-wide by shedding frames from by_peer heavier than `mine`. Tries the
    /// cached ranking first, then a fresh one if a queue became trimmable since.
    pub(crate) fn make_room(&self, mine: &Channels, cost: usize) -> bool {
        if self.trim_peer(&self.ranked(false), mine, cost) {
            return true;
        }
        self.rank_stale.load(Ordering::Acquire) && self.trim_peer(&self.ranked(true), mine, cost)
    }

    /// Sheds from the first few eligible by_peer in `order`, but only if together they hold enough.
    /// It sheds a little more than needed (up to `TRIM_CHUNK`) so the next frames find room.
    pub(crate) fn trim_peer(&self, order: &Ranked, mine: &Channels, cost: usize) -> bool {
        let eligible = |theirs: &&Arc<Channels>| !std::ptr::eq(theirs.as_ref(), mine) && !theirs.stopped.load(Ordering::Acquire) && theirs.trimmable.load(Ordering::Acquire) > 0;
        let victims: Vec<&Arc<Channels>> = order.iter().filter(eligible).take(TRIM_TRIES).filter(|theirs| theirs.gauge.outranks(&mine.gauge)).collect();
        let available: usize = victims.iter().map(|victim| victim.trimmable.load(Ordering::Acquire)).sum();
        if available < cost {
            return false;
        }
        let goal = (cost * 4).clamp(cost, TRIM_CHUNK.max(cost));
        let mut freed = 0;
        for victim in victims {
            if freed >= cost {
                break;
            }
            freed += victim.shed(goal - freed);
        }
        freed >= cost
    }
}
