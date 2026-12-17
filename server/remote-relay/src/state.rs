//! Everything the relay keeps in memory: who's connected, pairing rooms, counters, and how new
//! open_sockets are let in.

use super::*;

/// The relay's whole state. Cheap to clone: every part is shared.
#[derive(Clone)]
pub struct Switchboard {
    pub(crate) config: Arc<RelaySettings>,
    /// Registered PCs by id.
    pub(crate) pcs: Arc<DashMap<Uuid, PcRecord>>,
    /// Registered phones by connection id.
    pub(crate) phones: Arc<DashMap<Uuid, ViewerEntry>>,
    /// For each PC, the phones following it, attached or still waiting.
    pub(crate) followers: Arc<DashMap<Uuid, HashSet<Uuid>>>,
    pub(crate) rooms: Arc<DashMap<String, PairRoom>>,
    /// Typed codes and the rooms they lead to.
    pub(crate) typed_codes: Arc<DashMap<String, CodeOwner>>,
    /// Pairing attempts per address, and per IPv6 /48.
    pub(crate) pair_attempts: Arc<DashMap<IpAddr, (Instant, u32)>>,
    pub(crate) pair_attempts_v6_48: Arc<DashMap<IpAddr, (Instant, u32)>>,
    /// Wrong typed codes relay-wide in the current window, and per network.
    pub(crate) typed_misses: Arc<Mutex<(Instant, u32)>>,
    pub(crate) typed_misses_by_net: Arc<DashMap<IpAddr, (Instant, u32)>>,
    pub(crate) open_sockets: Arc<AtomicUsize>,
    /// Address groups at every level, by prefix.
    pub(crate) address_groups: Arc<DashMap<AddressKey, Arc<Group>>>,
    /// Held while a connection is let in, with when the groups were last pruned.
    pub(crate) admission_gate: Arc<Mutex<Option<Instant>>>,
    pub(crate) trimmer: Arc<Shedder>,
    pub(crate) bytes_waiting: Arc<AtomicUsize>,
    pub(crate) control_queued: Arc<AtomicUsize>,
    pub(crate) proxy_warned: Arc<AtomicBool>,
}

/// A prefix and its length.
pub(crate) type AddressKey = (IpAddr, u8);

/// A registered PC.
pub(crate) struct PcRecord {
    pub(crate) link_id: Uuid,
    pub(crate) secret_hash: String,
    /// Hashes of the room tokens of devices it accepts.
    pub(crate) allowed_tokens: HashSet<String>,
    pub(crate) post: Postbox,
    pub(crate) phones_attached: HashMap<Uuid, Attached>,
}

/// A phone attached to a PC.
pub(crate) struct Attached {
    pub(crate) token_hash: String,
    pub(crate) since: Instant,
}

/// A registered phone.
pub(crate) struct ViewerEntry {
    pub(crate) post: Postbox,
    pub(crate) subscriptions: HashMap<Uuid, FollowEntry>,
    /// PCs that have been turning it away, and since when.
    pub(crate) refused_since: HashMap<Uuid, Instant>,
}

/// A PC a phone follows.
#[derive(Clone)]
pub(crate) struct FollowEntry {
    pub(crate) device_id: Uuid,
    pub(crate) token_hash: String,
    pub(crate) since: Instant,
    /// Dropped by the PC, or replaced by a newer socket; not attached again until resubscribed.
    pub(crate) kicked: bool,
    pub(crate) restart: bool,
}

/// An open pairing room.
pub(crate) struct PairRoom {
    pub(crate) pc_id: Uuid,
    pub(crate) pc_conn_id: Uuid,
    pub(crate) manual_code: Option<String>,
    pub(crate) opened: Instant,
    pub(crate) closes_at: Instant,
    /// The phone in it, if one has joined.
    pub(crate) viewer_id: Option<Uuid>,
    /// How many joins it has had (capped at `ROOM_JOIN_LIMIT`).
    pub(crate) joins: u8,
}

/// The open_sockets of one address prefix, and what they've sent and tried.
pub(crate) struct Group {
    pub(crate) sockets_open: AtomicUsize,
    pub(crate) queued: AtomicUsize,
    pub(crate) rate: Mutex<Inflow>,
    pub(crate) slot: Mutex<Attempts>,
}

/// A group's connection attempts.
pub(crate) struct Attempts {
    pub(crate) connect_tokens: Allowance,
    /// Recent attempts by this group.
    pub(crate) tried: Decay,
    /// Recent attempts from narrower groups seen for the first time.
    pub(crate) arrivals: Decay,
    pub(crate) last_seen: Instant,
    pub(crate) last_evicted: Option<Instant>,
}

impl Group {
    pub(crate) fn sockets_open(&self) -> usize {
        self.sockets_open.load(Ordering::Acquire)
    }

    pub(crate) fn attempts(&self) -> std::sync::MutexGuard<'_, Attempts> {
        self.slot.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn inflow(&self) -> std::sync::MutexGuard<'_, Inflow> {
        self.rate.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether this group pushed someone out to get in within `window`.
    pub(crate) fn swapped_within(&self, window: Duration, now: Instant) -> bool {
        self.attempts().last_evicted.is_some_and(|evicted| now.duration_since(evicted) < window)
    }
}

/// One level of the address hierarchy an address belongs to.
pub(crate) struct AddressLevel {
    pub(crate) key: AddressKey,
    pub(crate) max_conns: usize,
    pub(crate) rate_scale: f64,
}

/// Which room and PC hold a typed code.
pub(crate) struct CodeOwner {
    pub(crate) pair_id: String,
    pub(crate) pc_id: Uuid,
}

impl Default for Switchboard {
    fn default() -> Self {
        Self::with_config(RelaySettings::default())
    }
}

impl Switchboard {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_config(config: RelaySettings) -> Self {
        Self {
            config: Arc::new(config),
            typed_misses: Arc::new(Mutex::new((Instant::now(), 0))),
            pcs: Arc::default(),
            phones: Arc::default(),
            followers: Arc::default(),
            rooms: Arc::default(),
            typed_codes: Arc::default(),
            pair_attempts: Arc::default(),
            pair_attempts_v6_48: Arc::default(),
            typed_misses_by_net: Arc::default(),
            open_sockets: Arc::default(),
            address_groups: Arc::default(),
            admission_gate: Arc::default(),
            trimmer: Arc::default(),
            bytes_waiting: Arc::default(),
            control_queued: Arc::default(),
            proxy_warned: Arc::default(),
        }
    }

    /// PCs, phones and pairing rooms right now.
    pub fn counts(&self) -> (usize, usize, usize) {
        (self.pcs.len(), self.phones.len(), self.rooms.len())
    }

    /// Bytes of routed frames and replies waiting to be delivered, over every socket.
    pub fn bytes_waiting(&self) -> usize {
        self.bytes_waiting.load(Ordering::Acquire)
    }

    /// Bytes of the relay's own messages and pairing payloads waiting, counted apart from
    /// `bytes_waiting` so they never crowd out routed frames.
    pub fn control_queued(&self) -> usize {
        self.control_queued.load(Ordering::Acquire)
    }

    /// Open sockets.
    pub fn open_sockets(&self) -> usize {
        self.open_sockets.load(Ordering::Acquire)
    }

    /// Closes rooms past their time and forgets counters and address groups that have gone quiet.
    pub fn sweep(&self) {
        let now = Instant::now();
        let over: Vec<String> = self.rooms.iter().filter(|room| room.closes_at <= now).map(|room| room.key().clone()).collect();
        for pair_id in over {
            if let Some((_, room)) = self.rooms.remove_if(&pair_id, |_, room| room.closes_at <= now) {
                after_room_closed(self, &pair_id, room);
            }
        }
        let fresh = |window: Duration| move |_: &IpAddr, (since, _): &mut (Instant, u32)| now.duration_since(*since) < window;
        self.pair_attempts.retain(fresh(PAIR_ATTEMPT_WINDOW));
        self.pair_attempts_v6_48.retain(fresh(PAIR_ATTEMPT_WINDOW));
        self.typed_misses_by_net.retain(fresh(TYPED_MISS_WINDOW));
        self.address_groups.retain(|_, group| group.sockets_open() > 0 || now.duration_since(group.attempts().last_seen) < GROUP_FORGET_AFTER);
    }

    /// Counts a pairing attempt against the address and its IPv6 /48; false once either is used up.
    pub(crate) fn pair_rate_ok(&self, ip: IpAddr, prefix: Option<IpAddr>) -> bool {
        if !count_pair_try(&self.pair_attempts, ip, PAIR_ATTEMPT_LIMIT) {
            return false;
        }
        prefix.is_none_or(|prefix| count_pair_try(&self.pair_attempts_v6_48, prefix, PAIR_ATTEMPT_LIMIT_V6_48))
    }

    /// Whether a typed code from `net` may still be tried. A network gets its share of the window's
    /// wrong guesses, and once the relay-wide allowance is gone only networks with no misses yet may try.
    pub(crate) fn typed_codes_left(&self, net: IpAddr) -> bool {
        let mut relay_wide = self.typed_misses.lock().unwrap_or_else(PoisonError::into_inner);
        if relay_wide.0.elapsed() >= TYPED_MISS_WINDOW {
            *relay_wide = (Instant::now(), 0);
        }
        let from_net = self.typed_misses_by_net.get(&net).filter(|entry| entry.0.elapsed() < TYPED_MISS_WINDOW).map_or(0, |entry| entry.1);
        let within_share = from_net < TYPED_MISS_LIMIT / TYPED_MISS_SHARE;
        within_share && (relay_wide.1 < TYPED_MISS_LIMIT || from_net == 0)
    }

    /// Records a wrong typed code from `net`.
    pub(crate) fn count_typed_miss(&self, net: IpAddr) {
        {
            let mut relay_wide = self.typed_misses.lock().unwrap_or_else(PoisonError::into_inner);
            relay_wide.1 = relay_wide.1.saturating_add(1);
        }
        let now = Instant::now();
        let mut window = self.typed_misses_by_net.entry(net).or_insert((now, 0));
        if now.duration_since(window.0) >= TYPED_MISS_WINDOW {
            *window = (now, 0);
        }
        window.1 = window.1.saturating_add(1);
    }

    /// The groups an address belongs to, narrowest first, with their caps and rate multipliers.
    pub(crate) fn address_tiers(&self, ip: IpAddr) -> Vec<AddressLevel> {
        let config = &self.config;
        let level = |key: AddressKey, max_conns: usize, rate_scale: f64| AddressLevel { key, max_conns, rate_scale };
        match ip.to_canonical() {
            IpAddr::V4(v4) => vec![level((IpAddr::V4(v4), 32), config.per_address_limit, 1.0), level(v4_prefix(v4, 24), config.per_site_limit, 4.0)],
            IpAddr::V6(v6) => [(64, config.per_address_limit, 1.0), (56, config.per_v6_56_limit, 2.0), (48, config.per_site_limit, 4.0), (32, config.per_v6_32_limit, 8.0)]
                .into_iter()
                .map(|(bits, max_conns, scale)| level((v6_prefix(v6, bits), bits), max_conns, scale))
                .collect(),
        }
    }

    /// A fresh group for a level: its traffic allowance scaled up for wider levels, and its
    /// connection allowance in proportion to its cap.
    pub(crate) fn new_group(&self, level: &AddressLevel) -> Group {
        let connects_scale = (level.max_conns as f64 / self.config.per_address_limit.max(1) as f64).max(1.0);
        let base = self.config.connect_limit;
        let connect_tokens = RateRule { msg_rate: base.msg_rate * connects_scale, msg_burst: base.msg_burst * connects_scale, ..base };
        let slot = Attempts { connect_tokens: Allowance::new(connect_tokens), tried: Decay::default(), arrivals: Decay::default(), last_seen: Instant::now(), last_evicted: None };
        Group { sockets_open: AtomicUsize::new(0), queued: AtomicUsize::new(0), rate: Mutex::new(Inflow::new(scaled(self.config.address_limit, level.rate_scale))), slot: Mutex::new(slot) }
    }

    /// Lets a new connection in, or says why not (429 for its own address groups, 503 for the relay
    /// as a whole). A full group makes room by closing one of its sockets, if it fairly can.
    pub(crate) fn admit(&self, ip: IpAddr) -> Result<SocketTicket, StatusCode> {
        let levels = self.address_tiers(ip);
        let now = Instant::now();
        let mut last_pruned = self.admission_gate.lock().unwrap_or_else(PoisonError::into_inner);
        let known: Vec<Option<Arc<Group>>> = levels.iter().map(|level| self.address_groups.get(&level.key).map(|group| group.clone())).collect();
        if out_of_connects(&known, now) {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let needs_new_groups = known.iter().any(Option::is_none);
        if needs_new_groups && !self.room_for_groups(&mut last_pruned, now) {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let groups: Vec<Arc<Group>> = levels.iter().enumerate().map(|(depth, level)| self.note_attempt(level, depth > 0 && known[depth - 1].is_none(), now)).collect();
        let first_full = levels.iter().zip(&groups).position(|(level, group)| group.sockets_open() >= level.max_conns);
        let seated = match first_full {
            Some(0) => self.drop_quietest(&groups),
            Some(depth) => self.clear_space(&groups, Some(depth), now),
            None if self.open_sockets() < self.config.total_socket_limit => true,
            None if self.clear_space(&groups, None, now) => true,
            None => return Err(StatusCode::SERVICE_UNAVAILABLE),
        };
        if !seated {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        self.open_sockets.fetch_add(1, Ordering::AcqRel);
        // A group's first connection makes it a new child of the next wider group.
        let mut narrower_opened = false;
        for group in &groups {
            if narrower_opened {
                group.inflow().children += 1;
            }
            narrower_opened = group.sockets_open.fetch_add(1, Ordering::AcqRel) == 0;
        }
        let spot = Arc::new(Spot { open_sockets: self.open_sockets.clone(), groups, released: AtomicBool::new(false) });
        Ok(SocketTicket { spot, ip: ip_bucket(ip), prefix: v6_prefix_48(ip), net: network_of(ip) })
    }

    /// The group for `level`, made if needed, with this attempt counted against it.
    fn note_attempt(&self, level: &AddressLevel, from_newcomer: bool, now: Instant) -> Arc<Group> {
        let group = self.address_groups.entry(level.key).or_insert_with(|| Arc::new(self.new_group(level))).clone();
        {
            let mut slot = group.attempts();
            slot.last_seen = now;
            slot.connect_tokens.spend(0, now);
            slot.tried.add(1.0, now);
            if from_newcomer {
                slot.arrivals.add(1.0, now);
            }
        }
        group
    }

    /// Whether another address group can be tracked. When there are too many, empty ones are
    /// pruned, but no more often than `PRUNE_EVERY`.
    pub(crate) fn room_for_groups(&self, last_pruned: &mut Option<Instant>, now: Instant) -> bool {
        let most = self.config.total_socket_limit.saturating_mul(GROUPS_PER_SOCKET);
        if self.address_groups.len() < most {
            return true;
        }
        if last_pruned.is_some_and(|at| now.duration_since(at) < PRUNE_EVERY) {
            return false;
        }
        *last_pruned = Some(now);
        self.address_groups.retain(|_, group| group.sockets_open() > 0);
        self.address_groups.len() < most
    }

    /// Makes room on a full address by closing its socket that's been silent longest, if that's
    /// past the point a live client would have answered a ping.
    pub(crate) fn drop_quietest(&self, mine: &[Arc<Group>]) -> bool {
        let silent_enough = self.config.ping_every + self.config.ping_every / 5;
        let same_address = |channels: &Arc<Channels>| channels.spot.groups.first().is_some_and(|group| Arc::ptr_eq(group, &mine[0]));
        let quietest = self
            .trimmer
            .by_peer
            .iter()
            .filter(|channels| !channels.stopped.load(Ordering::Acquire) && same_address(channels.value()))
            .map(|channels| (channels.silent_for(), channels.clone()))
            .filter(|(silent, _)| *silent >= silent_enough)
            .max_by_key(|(silent, _)| *silent);
        match quietest {
            Some((_, channels)) => {
                channels.kill();
                true
            }
            None => false,
        }
    }

    /// Makes room by closing a socket of a group bigger than ours, where the two first differ
    /// counting from the widest level. `scope` limits the search to sockets sharing our group at
    /// that depth (None: anywhere). The victim is the newest socket of the busiest such group, and our
    /// group can't do this again within `evict_every`.
    pub(crate) fn clear_space(&self, mine: &[Arc<Group>], scope: Option<usize>, now: Instant) -> bool {
        let window = self.config.evict_every;
        let mut best: Option<([usize; 4], Instant, Arc<Channels>, usize)> = None;
        for entry in self.trimmer.by_peer.iter() {
            let channels = entry.value();
            let theirs = &channels.spot.groups;
            if channels.stopped.load(Ordering::Acquire) {
                continue;
            }
            let outside_scope = scope.is_some_and(|depth| theirs.len() != mine.len() || !Arc::ptr_eq(&theirs[depth], &mine[depth]));
            if outside_scope {
                continue;
            }
            // Counting from the widest level, where their groups and ours first part.
            let Some(from_top) = theirs.iter().rev().zip(mine.iter().rev()).position(|(t, m)| !Arc::ptr_eq(t, m)) else { continue };
            let their_group = &theirs[theirs.len() - 1 - from_top];
            let my_group = &mine[mine.len() - 1 - from_top];
            if their_group.sockets_open() <= my_group.sockets_open() + 1 || my_group.swapped_within(window, now) {
                continue;
            }
            let mut rank = [0usize; 4];
            for (place, group) in rank.iter_mut().zip(theirs.iter().rev()) {
                *place = group.sockets_open();
            }
            let better = best.as_ref().is_none_or(|(rank_so_far, opened_so_far, ..)| (rank, channels.opened) > (*rank_so_far, *opened_so_far));
            if better {
                best = Some((rank, channels.opened, channels.clone(), from_top));
            }
        }
        let Some((_, _, victim, from_top)) = best else { return false };
        victim.kill();
        mine[mine.len() - 1 - from_top].attempts().last_evicted = Some(now);
        true
    }

    /// The client's address: `X-Real-IP` when the peer is loopback or a trusted proxy, otherwise
    /// the peer itself (with a one-time warning if an untrusted peer sent the header).
    pub(crate) fn client_ip(&self, peer: IpAddr, headers: &HeaderMap) -> IpAddr {
        let peer = peer.to_canonical();
        let claimed = headers.get("x-real-ip").and_then(|value| value.to_str().ok()).and_then(|text| text.trim().parse::<IpAddr>().ok());
        let Some(claimed) = claimed else { return peer };
        if peer.is_loopback() || self.config.proxies_trusted.contains(&peer) {
            return claimed.to_canonical();
        }
        if !self.proxy_warned.swap(true, Ordering::Relaxed) {
            warn!(%peer, "ignoring X-Real-IP from an untrusted peer; list the proxy in RELAY_TRUSTED_PROXIES");
        }
        peer
    }
}
