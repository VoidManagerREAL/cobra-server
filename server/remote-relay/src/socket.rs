//! One WebSocket from start to end: its read loop, deadlines, rate limiting and frame routing.

use super::*;

/// What a socket has registered as.
#[derive(Clone, Copy)]
pub(crate) enum Side {
    Unknown,
    Pc { pc_id: Uuid },
    Phone,
}

/// Whether to keep reading after a message.
#[derive(PartialEq, Eq)]
pub(crate) enum Next {
    Read,
    Hang,
}

/// One socket's state.
pub(crate) struct Link {
    pub(crate) id: Uuid,
    pub(crate) role: Side,
    pub(crate) post: Postbox,
    /// Its address bucket, IPv6 /48 and wider network.
    pub(crate) ip: IpAddr,
    pub(crate) prefix: Option<IpAddr>,
    pub(crate) net: IpAddr,
    /// What it may send, and its address groups.
    pub(crate) bucket: Allowance,
    pub(crate) groups: Vec<Arc<Group>>,
    pub(crate) control: Allowance,
    pub(crate) last_rate_notice: Option<Instant>,
    /// Frames for targets it isn't attached to, in the current window.
    pub(crate) misroutes: (Instant, u32),
    /// The room it opened, as a PC.
    pub(crate) my_room: Option<String>,
    /// Rooms it joined, as a phone.
    pub(crate) rooms_joined: HashSet<String>,
}

/// Serves a socket until it closes, goes quiet, outstays its activity or breaks a rule.
pub(crate) async fn handle_socket(socket: WebSocket, state: Switchboard, guard: SocketTicket) {
    let config = state.config.clone();
    let (sink, mut incoming) = socket.split();
    let (post, inbox) = Postbox::new(&state, guard.spot.clone());
    let channels = post.channels.clone();
    let mut writer = tokio::spawn(write_loop(sink, inbox, config.send_deadline, config.queue_max_age));
    let opened = Instant::now();
    let mut conn = Link {
        id: Uuid::new_v4(),
        role: Side::Unknown,
        post,
        ip: guard.ip,
        prefix: guard.prefix,
        net: guard.net,
        bucket: Allowance::new(config.phone_limit),
        groups: guard.spot.groups.clone(),
        control: Allowance::new(config.control_limit),
        last_rate_notice: None,
        misroutes: (opened, 0),
        my_room: None,
        rooms_joined: HashSet::new(),
    };
    let mut last_heard = opened;
    // Since when the socket has had nothing to do, and a cached answer to whether it has.
    let mut idle_purpose_since: Option<Instant> = None;
    let mut has_purpose: Option<bool> = None;
    let mut ping = tokio::time::interval_at((opened + config.ping_every).into(), config.ping_every);
    let mut writer_finished = false;

    loop {
        let mut deadline = last_heard + config.idle_limit;
        if matches!(conn.role, Side::Unknown) {
            deadline = deadline.min(opened + config.hello_deadline);
        } else if !*has_purpose.get_or_insert_with(|| conn.has_purpose(&state)) {
            let since = *idle_purpose_since.get_or_insert_with(Instant::now);
            deadline = deadline.min(since + config.aimless_limit);
        } else {
            idle_purpose_since = None;
        }
        tokio::select! {
            _ = &mut writer => {
                writer_finished = true;
                break;
            }
            _ = ping.tick() => {
                conn.post.control(Message::Ping(Bytes::new()));
                has_purpose = None;
            }
            () = channels.activity.notified() => has_purpose = None,
            () = tokio::time::sleep_until(deadline.into()) => {
                let gone_quiet = Instant::now() >= last_heard + config.idle_limit;
                if gone_quiet || matches!(conn.role, Side::Unknown) {
                    break;
                }
                if idle_purpose_since.is_some() && !conn.has_purpose(&state) {
                    conn.post.say(&error_msg("no_purpose"));
                    break;
                }
                idle_purpose_since = None;
                has_purpose = None;
            }
            next = incoming.next() => {
                let Some(Ok(msg)) = next else { break };
                // Only complete data messages count as hearing from it: control frames can arrive
                // in the middle of an unfinished fragmented message, which mustn't keep it alive.
                if matches!(msg, Message::Text(_) | Message::Binary(_)) {
                    last_heard = Instant::now();
                    channels.hear();
                }
                conn.throttle(frame_len(&msg)).await;
                if conn.on_message(&state, msg) == Next::Hang {
                    break;
                }
            }
        }
    }

    cleanup(&state, &conn);
    conn.post.close();
    drop(conn);
    if !writer_finished && tokio::time::timeout(config.send_deadline, &mut writer).await.is_err() {
        writer.abort();
    }
    drop(guard);
}

impl Link {
    /// Waits until the socket's and its address groups' allowances cover a message, then charges
    /// them. Nothing is read in the meantime, so TCP slows the sender to its allowance.
    pub(crate) async fn throttle(&mut self, len: usize) {
        loop {
            let now = Instant::now();
            let own_wait = self.bucket.wait_at(len, now);
            let wait = if own_wait.is_zero() { inflow_wait(&self.groups, len, now) } else { own_wait };
            if wait.is_zero() {
                charge_inflow(&self.groups, len, now);
                self.bucket.spend(len, now);
                return;
            }
            self.rate_limited(now);
            tokio::time::sleep(wait.max(Duration::from_millis(1))).await;
        }
    }

    /// Says `rate_limited`, at most once per `RATE_NOTICE_GAP`.
    pub(crate) fn rate_limited(&mut self, now: Instant) {
        let due = self.last_rate_notice.is_none_or(|said| now.duration_since(said) >= RATE_NOTICE_GAP);
        if due {
            self.last_rate_notice = Some(now);
            self.post.flag("rate_limited");
        }
    }

    /// Takes one control message from the control allowance.
    pub(crate) fn control_budget_ok(&mut self) -> bool {
        if self.control.take(0) {
            return true;
        }
        self.rate_limited(Instant::now());
        false
    }

    /// Whether the socket has a reason to stay open: a PC that accepts some device or holds a room;
    /// a phone attached to (or able to attach to) a PC, or sitting in a room.
    pub(crate) fn has_purpose(&self, state: &Switchboard) -> bool {
        let holds_room = self.my_room.as_ref().is_some_and(|id| state.rooms.get(id).is_some_and(|room| room.pc_conn_id == self.id));
        if let Side::Pc { pc_id } = self.role {
            return holds_room || state.pcs.get(&pc_id).is_some_and(|pc| pc.link_id == self.id && !pc.allowed_tokens.is_empty());
        }
        let can_reach = |pc_id: &Uuid, sub: &FollowEntry| state.pcs.get(pc_id).is_some_and(|pc| pc.phones_attached.contains_key(&self.id) || (!sub.kicked && pc.allowed_tokens.contains(&sub.token_hash)));
        let following = state.phones.get(&self.id).is_some_and(|viewer| viewer.subscriptions.iter().any(|(pc_id, sub)| can_reach(pc_id, sub)));
        following || self.rooms_joined.iter().any(|id| state.rooms.get(id).is_some_and(|room| room.viewer_id == Some(self.id)))
    }

    /// A phone's frame for a PC it isn't attached to. A few happen when a PC has just left; a steady
    /// stream is probing, and ends the socket. (A PC's frames for phones that left are just dropped:
    /// any device can come and go at will, and mustn't be able to get the PC disconnected that way.)
    pub(crate) fn misrouted(&mut self) -> Next {
        let now = Instant::now();
        let (started, count) = &mut self.misroutes;
        if now.duration_since(*started) >= STRAY_WINDOW {
            (*started, *count) = (now, 0);
        }
        *count += 1;
        if *count > STRAY_LIMIT { Next::Hang } else { Next::Read }
    }

    pub(crate) fn on_message(&mut self, state: &Switchboard, msg: Message) -> Next {
        match msg {
            Message::Text(text) => self.handle_text(state, &text),
            Message::Binary(bytes) => self.handle_binary(state, &bytes),
            Message::Ping(_) | Message::Pong(_) => Next::Read,
            Message::Close(_) => Next::Hang,
        }
    }

    pub(crate) fn handle_text(&mut self, state: &Switchboard, text: &str) -> Next {
        if text.len() > TEXT_FRAME_LIMIT {
            self.post.flag("frame_too_large");
            return Next::Read;
        }
        let Ok(msg) = serde_json::from_str::<ClientMsg>(text) else {
            self.post.flag("bad_json");
            return Next::Read;
        };
        self.handle_control(state, msg)
    }

    /// A routed frame: `[FRAME_VERSION][target id, 16 bytes][sealed payload]`.
    pub(crate) fn handle_binary(&mut self, state: &Switchboard, bytes: &[u8]) -> Next {
        let limit = match self.role {
            Side::Unknown => return Next::Hang,
            Side::Pc { .. } => PC_FRAME_LIMIT,
            Side::Phone => PHONE_FRAME_LIMIT,
        };
        if bytes.len() > limit {
            self.post.flag("frame_too_large");
            return Next::Read;
        }
        if bytes.len() < FRAME_HEADER_LEN {
            return Next::Read;
        }
        if bytes[0] != FRAME_VERSION {
            self.post.flag("bad_version");
            return Next::Read;
        }
        let Ok(target) = Uuid::from_slice(&bytes[1..FRAME_HEADER_LEN]) else { return Next::Read };
        match self.role {
            Side::Pc { pc_id } => {
                route_to_viewer(state, pc_id, self.id, target, bytes);
                Next::Read
            }
            Side::Phone if route_to_pc(state, self.id, target, bytes) => Next::Read,
            Side::Phone => self.misrouted(),
            Side::Unknown => Next::Hang,
        }
    }

    /// Whether the client speaks a protocol version we accept; if not, it's told to upgrade.
    pub(crate) fn protocol_supported(&self, proto: Option<u32>) -> bool {
        let new_enough = proto.is_some_and(|version| version >= OLDEST_PROTOCOL);
        if !new_enough {
            self.post.say(&error_msg("upgrade_required"));
        }
        new_enough
    }

    /// Registers the socket as a phone, if it isn't anything yet.
    pub(crate) fn register_phone(&mut self, state: &Switchboard) {
        if !matches!(self.role, Side::Unknown) {
            return;
        }
        let entry = ViewerEntry { post: self.post.clone(), subscriptions: HashMap::new(), refused_since: HashMap::new() };
        state.phones.insert(self.id, entry);
        self.role = Side::Phone;
    }
}
