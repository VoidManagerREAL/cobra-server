//! What each control message does.

use super::*;

impl Link {
    pub(crate) fn handle_control(&mut self, state: &Switchboard, msg: ClientMsg) -> Next {
        if msg.throttled(self.role) && !self.control_budget_ok() {
            return Next::Read;
        }
        if msg.can_change_activity() {
            self.post.channels.activity.notify_one();
        }
        match msg {
            ClientMsg::Ping => {
                self.post.say(&ServerMsg::Pong);
                Next::Read
            }
            ClientMsg::PcHello { pc_id, pc_secret_hash, allowed_tokens, proto, app } => self.pc_hello(state, pc_id, pc_secret_hash, allowed_tokens, proto, app.as_deref()),
            ClientMsg::PcTokens { allowed_tokens } => self.set_pc_devices(state, allowed_tokens),
            ClientMsg::PairOpen { pair_id, manual_code } => self.start_pairing(state, &pair_id, manual_code.as_deref()),
            ClientMsg::PairClose { pair_id } => self.pair_close(state, &pair_id),
            ClientMsg::PairMsg { pair_id, viewer_id, data } => self.pair_msg(state, &pair_id, viewer_id, &data),
            ClientMsg::PairExtend { pair_id } => self.pair_extend(state, &pair_id),
            ClientMsg::KickViewer { viewer_id, code } => self.kick_viewer(state, viewer_id, code.as_deref()),
            ClientMsg::PairJoin { pair_id, data, proto } => self.join_pairing(state, &pair_id, &data, proto),
            ClientMsg::Subscribe { pcs, proto } => self.follow_pcs(state, pcs, proto),
            ClientMsg::Unsubscribe { pc_id } => self.unsubscribe(state, pc_id),
        }
    }

    /// A PC registers. Its id must follow from its secret hash, and a PC already registered under
    /// that id is replaced only by one with the same secret. Phones waiting for it get another chance.
    pub(crate) fn pc_hello(&mut self, state: &Switchboard, pc_id: Uuid, pc_secret_hash: String, allowed_tokens: Vec<String>, proto: Option<u32>, app: Option<&str>) -> Next {
        if !matches!(self.role, Side::Unknown) {
            self.post.say(&error_msg("already_registered"));
            return Next::Read;
        }
        if !self.protocol_supported(proto) {
            return Next::Hang;
        }
        if let Some(min) = state.config.oldest_app {
            let too_old = app.and_then(read_version).is_none_or(|version| version < min);
            if too_old {
                let min = format!("{}.{}.{}", min.0, min.1, min.2);
                self.post.say(&ServerMsg::Err { code: "upgrade_required", pair_id: None, min: Some(&min) });
                return Next::Hang;
            }
        }
        let secret_hash = pc_secret_hash.to_ascii_lowercase();
        if !is_hex64(&secret_hash) {
            self.post.say(&error_msg("bad_secret_hash"));
            return Next::Hang;
        }
        if pc_id_from_hash(&secret_hash) != pc_id {
            self.post.say(&error_msg("forbidden"));
            return Next::Hang;
        }
        let entry = PcRecord { link_id: self.id, secret_hash, allowed_tokens: tokens_of(allowed_tokens), post: self.post.clone(), phones_attached: HashMap::new() };
        match state.pcs.entry(pc_id) {
            Entry::Occupied(existing) if existing.get().secret_hash != entry.secret_hash => {
                self.post.say(&error_msg("forbidden"));
                return Next::Hang;
            }
            Entry::Occupied(mut existing) => existing.insert(entry).post.close(),
            Entry::Vacant(slot) => _ = slot.insert(entry),
        }
        self.role = Side::Pc { pc_id };
        self.bucket = Allowance::new(state.config.pc_limit);
        self.post.channels.activity.notify_one();
        self.post.say(&ServerMsg::PcReady { pc_id });
        // A fresh registration forgives earlier kicks.
        for viewer_id in followers_of(state, pc_id) {
            let Some(mut viewer) = state.phones.get_mut(&viewer_id) else { continue };
            if let Some(sub) = viewer.subscriptions.get_mut(&pc_id) {
                sub.kicked = false;
            }
        }
        let_waiting_in(state, pc_id);
        debug!(%pc_id, link_id = %self.id, "PC registered");
        Next::Read
    }

    /// The PC's new list of accepted devices: attached phones are checked against it, and waiting ones
    /// let in.
    pub(crate) fn set_pc_devices(&mut self, state: &Switchboard, allowed_tokens: Vec<String>) -> Next {
        let Side::Pc { pc_id } = self.role else {
            self.post.say(&error_msg("not_pc"));
            return Next::Read;
        };
        let attached: Vec<Uuid> = {
            let Some(mut pc) = state.pcs.get_mut(&pc_id) else { return Next::Read };
            if pc.link_id != self.id {
                return Next::Hang;
            }
            pc.allowed_tokens = tokens_of(allowed_tokens);
            pc.phones_attached.keys().copied().collect()
        };
        for viewer_id in attached {
            recheck_phone(state, pc_id, viewer_id);
        }
        let_waiting_in(state, pc_id);
        self.post.say(&ServerMsg::PcTokensOk);
        Next::Read
    }

    /// Opens a pairing room (closing the PC's previous one).
    pub(crate) fn start_pairing(&mut self, state: &Switchboard, pair_id: &str, manual_code: Option<&str>) -> Next {
        let Side::Pc { pc_id } = self.role else {
            self.post.say(&error_msg("not_pc"));
            return Next::Read;
        };
        let Some(pair_id) = clean_pair_id(pair_id) else {
            self.post.say(&ServerMsg::PairErr { code: "bad_pair_id" });
            return Next::Read;
        };
        if let Some(previous) = self.my_room.take() {
            close_own_room(state, &previous, self.id);
        }
        if open_room(state, pc_id, self.id, &pair_id, manual_code.and_then(clean_manual_code)) {
            self.post.say(&ServerMsg::PairOpened { pair_id: &pair_id });
            self.my_room = Some(pair_id);
        } else {
            self.post.say(&ServerMsg::Err { code: "pair_taken", pair_id: Some(&pair_id), min: None });
        }
        Next::Read
    }

    pub(crate) fn pair_close(&mut self, state: &Switchboard, pair_id: &str) -> Next {
        let Side::Pc { .. } = self.role else { return Next::Read };
        let Some(pair_id) = clean_pair_id(pair_id) else { return Next::Read };
        close_own_room(state, &pair_id, self.id);
        if self.my_room.as_deref() == Some(pair_id.as_str()) {
            self.my_room = None;
            self.post.channels.activity.notify_one();
        }
        Next::Read
    }

    /// Passes a PC's pairing message to the phone in its room.
    pub(crate) fn pair_msg(&mut self, state: &Switchboard, pair_id: &str, viewer_id: Uuid, data: &str) -> Next {
        let Side::Pc { pc_id } = self.role else { return Next::Read };
        let Some(pair_id) = clean_pair_id(pair_id) else { return Next::Read };
        if data.len() > PAIR_DATA_LIMIT {
            self.post.flag("frame_too_large");
            return Next::Read;
        }
        let in_room = state.rooms.get(&pair_id).is_some_and(|room| room.pc_id == pc_id && room.pc_conn_id == self.id && room.viewer_id == Some(viewer_id));
        if !in_room {
            return Next::Read;
        }
        if let Some(phone_post) = state.phones.get(&viewer_id).map(|viewer| viewer.post.clone()) {
            phone_post.forward(&ServerMsg::PairMsg { pair_id: &pair_id, data });
        }
        Next::Read
    }

    pub(crate) fn pair_extend(&mut self, state: &Switchboard, pair_id: &str) -> Next {
        if let (Side::Pc { .. }, Some(pair_id)) = (self.role, clean_pair_id(pair_id)) {
            extend_room(state, &pair_id, self.id);
        }
        Next::Read
    }

    /// The PC drops one of its phones, with a reason the phone may be told (others read as offline).
    pub(crate) fn kick_viewer(&mut self, state: &Switchboard, viewer_id: Uuid, code: Option<&str>) -> Next {
        let Side::Pc { pc_id } = self.role else { return Next::Read };
        let removed = state.pcs.get_mut(&pc_id).is_some_and(|mut pc| pc.link_id == self.id && pc.phones_attached.remove(&viewer_id).is_some());
        if !removed {
            return Next::Read;
        }
        note_kicked(state, viewer_id, pc_id);
        let told = match TOLD_KICK_CODES.into_iter().find(|reason| code == Some(*reason)) {
            Some(reason) => ServerMsg::PcErr { pc_id, code: reason },
            None => ServerMsg::PcOffline { pc_id },
        };
        if let Some(phone_post) = state.phones.get(&viewer_id).map(|viewer| viewer.post.clone()) {
            phone_post.say_about(pc_id, &told);
        }
        self.post.say_about(viewer_id, &ServerMsg::ViewerLeft { viewer_id });
        let_waiting_in(state, pc_id);
        Next::Read
    }

    /// A phone joins a pairing room by id or typed code. New joins are rate limited per address, and
    /// typed codes against the relay's guess allowance; a phone already in the room only uses its
    /// control allowance. A room taken by another phone answers `busy`, and so does one joined too
    /// often.
    pub(crate) fn join_pairing(&mut self, state: &Switchboard, pair_id: &str, data: &str, proto: Option<u32>) -> Next {
        if let Side::Pc { .. } = self.role {
            self.post.say(&error_msg("wrong_role"));
            return Next::Read;
        }
        if !self.protocol_supported(proto) {
            return Next::Hang;
        }
        if data.len() > PAIR_DATA_LIMIT {
            self.post.flag("frame_too_large");
            return Next::Read;
        }
        let (found, typed) = find_room(state, pair_id);
        let already_in = found.as_ref().is_some_and(|id| state.rooms.get(id).is_some_and(|room| room.viewer_id == Some(self.id)));
        if already_in {
            if !self.control_budget_ok() {
                return Next::Read;
            }
        } else {
            let allowed = state.pair_rate_ok(self.ip, self.prefix) && (!typed || state.typed_codes_left(self.net));
            if !allowed {
                self.post.say(&ServerMsg::PairErr { code: "rate_limited" });
                return Next::Hang;
            }
        }
        self.register_phone(state);

        let Some(room_id) = found else {
            if typed {
                state.count_typed_miss(self.net);
            }
            self.post.say(&ServerMsg::PairErr { code: "not_found" });
            return Next::Read;
        };
        let (pc_id, taken) = match self.take_seat(state, &room_id) {
            Ok(spot) => spot,
            Err(code) => {
                self.post.say(&ServerMsg::PairErr { code });
                return Next::Read;
            }
        };
        if !taken {
            self.rooms_joined.retain(|id| state.rooms.contains_key(id));
            self.rooms_joined.insert(room_id.clone());
        }
        match state.pcs.get(&pc_id).map(|pc| pc.post.clone()) {
            Some(pc_post) => pc_post.forward(&ServerMsg::PairJoined { pair_id: &room_id, viewer_id: self.id, data }),
            None => self.post.say(&ServerMsg::PairErr { code: "not_found" }),
        }
        if taken {
            self.post.say(&ServerMsg::PairErr { code: "busy" });
        }
        Next::Read
    }

    /// Sits this phone in a room: its PC, and whether another phone already holds it. Errors with the
    /// code to answer when the room is gone, expired or joined too often.
    fn take_seat(&self, state: &Switchboard, room_id: &str) -> Result<(Uuid, bool), &'static str> {
        let Some(mut room) = state.rooms.get_mut(room_id) else { return Err("not_found") };
        if room.closes_at <= Instant::now() {
            drop(room);
            close_room(state, room_id);
            return Err("expired");
        }
        let taken = room.viewer_id.is_some_and(|viewer| viewer != self.id);
        if !taken {
            if room.viewer_id.is_none() {
                room.joins = 0;
            }
            if room.joins >= ROOM_JOIN_LIMIT {
                return Err("busy");
            }
            room.joins += 1;
            room.viewer_id = Some(self.id);
        }
        Ok((room.pc_id, taken))
    }

    /// A phone's complete list of PCs to follow. Ones no longer listed are let go; each listed one is
    /// attached if it can be, and the phone hears where each stands.
    pub(crate) fn follow_pcs(&mut self, state: &Switchboard, items: Vec<serde_json::Value>, proto: Option<u32>) -> Next {
        if let Side::Pc { .. } = self.role {
            self.post.say(&error_msg("wrong_role"));
            return Next::Read;
        }
        if !self.protocol_supported(proto) {
            return Next::Hang;
        }
        self.register_phone(state);
        let (mut wanted, refused) = read_follow_list(items);
        let previous: Vec<Uuid> = match state.phones.get_mut(&self.id) {
            Some(mut viewer) => {
                // Keep each PC's place in line, and a kick unless the token changed or a restart asked.
                for (pc_id, sub) in &mut wanted {
                    if let Some(kept) = viewer.subscriptions.get(pc_id) {
                        sub.since = kept.since;
                        sub.kicked = kept.kicked && kept.token_hash == sub.token_hash && !sub.restart;
                    }
                }
                let previous = viewer.subscriptions.keys().copied().collect();
                viewer.subscriptions = wanted.clone();
                previous
            }
            None => Vec::new(),
        };
        for pc_id in previous.into_iter().filter(|pc_id| !wanted.contains_key(pc_id)) {
            forget_follower(state, pc_id, self.id);
            detach_phone(state, self.id, pc_id);
        }
        for (&pc_id, sub) in &wanted {
            state.followers.entry(pc_id).or_default().insert(self.id);
            if sub.kicked {
                self.post.say_about(pc_id, &ServerMsg::PcOffline { pc_id });
                continue;
            }
            self.attach_one(state, pc_id, sub);
        }
        for pc_id in refused.into_iter().take(REFUSED_REPLY_LIMIT) {
            self.post.say(&ServerMsg::PcErr { pc_id, code: "too_many" });
        }
        Next::Read
    }

    /// Tries to attach to one PC from a `follow_pcs`, telling the phone how it went.
    fn attach_one(&self, state: &Switchboard, pc_id: Uuid, sub: &FollowEntry) {
        match attach_phone(state, pc_id, self.id, sub) {
            Attachment::Added { pc_post, evicted } => {
                forget_refusal(state, pc_id, self.id);
                evict_sockets(state, pc_id, &pc_post, evicted);
                introduce(&self.post, &pc_post, pc_id, self.id, sub);
            }
            Attachment::Present(pc_post) => {
                forget_refusal(state, pc_id, self.id);
                if sub.restart {
                    introduce(&self.post, &pc_post, pc_id, self.id, sub);
                }
            }
            Attachment::NoRoom => self.post.say_about(pc_id, &ServerMsg::PcErr { pc_id, code: "full" }),
            Attachment::Gone(pc_post) => {
                self.post.say_about(pc_id, &ServerMsg::PcOffline { pc_id });
                pc_post.say_about(self.id, &ServerMsg::ViewerLeft { viewer_id: self.id });
                let_waiting_in(state, pc_id);
            }
            Attachment::Denied { unauthorized } => {
                if unauthorized && count_refusal(state, pc_id, self.id) >= state.config.stale_follow {
                    forget_follower(state, pc_id, self.id);
                }
                self.post.say_about(pc_id, &ServerMsg::PcOffline { pc_id });
            }
        }
    }

    pub(crate) fn unsubscribe(&mut self, state: &Switchboard, pc_id: Uuid) -> Next {
        let was_following = state.phones.get_mut(&self.id).is_some_and(|mut viewer| viewer.subscriptions.remove(&pc_id).is_some());
        if was_following {
            self.post.channels.activity.notify_one();
            forget_follower(state, pc_id, self.id);
            detach_phone(state, self.id, pc_id);
        }
        Next::Read
    }
}
