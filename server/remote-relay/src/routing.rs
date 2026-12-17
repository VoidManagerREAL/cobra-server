//! Following PCs: subscriptions, attaching phones to PCs, and passing sealed frames between them.
//!
//! A note on locking: a DashMap guard is never held while calling something that may lock the same
//! map again; values needed afterwards (outboxes, subscriptions) are cloned out first.

use super::*;

/// The PCs a `follow_pcs` asks for, and those over `FOLLOW_LIMIT` that are refused. Malformed
/// and repeated entries are skipped.
pub(crate) fn read_follow_list(items: Vec<serde_json::Value>) -> (HashMap<Uuid, FollowEntry>, Vec<Uuid>) {
    let mut accepted: HashMap<Uuid, FollowEntry> = HashMap::new();
    let mut refused: Vec<Uuid> = Vec::new();
    for item in items.into_iter().filter_map(|item| serde_json::from_value::<SubItem>(item).ok()) {
        let seen = accepted.contains_key(&item.pc_id) || refused.contains(&item.pc_id);
        if seen {
            continue;
        }
        if accepted.len() >= FOLLOW_LIMIT {
            refused.push(item.pc_id);
            continue;
        }
        let subscription = FollowEntry { device_id: item.device_id, token_hash: hex_sha256(&item.room_token), since: Instant::now(), kicked: false, restart: item.restart };
        accepted.insert(item.pc_id, subscription);
    }
    (accepted, refused)
}

/// A routed frame readdressed: the target id in its header becomes the sender's.
pub(crate) fn rewrap(source: Uuid, bytes: &[u8]) -> Message {
    let payload = &bytes[FRAME_HEADER_LEN..];
    let mut frame = Vec::with_capacity(FRAME_HEADER_LEN + payload.len());
    frame.push(FRAME_VERSION);
    frame.extend_from_slice(source.as_bytes());
    frame.extend_from_slice(payload);
    Message::Binary(frame.into())
}

/// Passes a PC's frame to one of its attached phones; false if that phone isn't attached to this
/// connection of the PC.
pub(crate) fn route_to_viewer(state: &Switchboard, pc_id: Uuid, link_id: Uuid, viewer_id: Uuid, bytes: &[u8]) -> bool {
    let attached = state.pcs.get(&pc_id).is_some_and(|pc| pc.link_id == link_id && pc.phones_attached.contains_key(&viewer_id));
    if !attached {
        return false;
    }
    let Some(phone_post) = state.phones.get(&viewer_id).map(|viewer| viewer.post.clone()) else { return false };
    phone_post.routed(pc_id, rewrap(pc_id, bytes));
    true
}

/// Passes a phone's frame to a PC it's attached to.
pub(crate) fn route_to_pc(state: &Switchboard, viewer_id: Uuid, pc_id: Uuid, bytes: &[u8]) -> bool {
    let pc_post = match state.pcs.get(&pc_id) {
        Some(pc) if pc.phones_attached.contains_key(&viewer_id) => pc.post.clone(),
        _ => return false,
    };
    pc_post.routed(viewer_id, rewrap(viewer_id, bytes));
    true
}

/// How an attempt to attach a phone to a PC went.
pub(crate) enum Attachment {
    /// Attached now, perhaps replacing the oldest socket of the same device.
    Added { pc_post: Postbox, evicted: Option<Uuid> },
    Present(Postbox),
    /// The PC has `PHONES_PER_PC` already.
    NoRoom,
    /// Was attached, but its token is no longer accepted.
    Gone(Postbox),
    /// Not attached: the PC is away, or (`unauthorized`) doesn't accept the token.
    Denied { unauthorized: bool },
}

pub(crate) fn attach_phone(state: &Switchboard, pc_id: Uuid, viewer_id: Uuid, sub: &FollowEntry) -> Attachment {
    let Some(mut pc) = state.pcs.get_mut(&pc_id) else {
        return Attachment::Denied { unauthorized: false };
    };
    if !pc.allowed_tokens.contains(&sub.token_hash) {
        if pc.phones_attached.remove(&viewer_id).is_some() {
            return Attachment::Gone(pc.post.clone());
        }
        return Attachment::Denied { unauthorized: true };
    }
    if pc.phones_attached.contains_key(&viewer_id) {
        return Attachment::Present(pc.post.clone());
    }
    // The same device may have a few sockets; past that, its oldest one gives way.
    let mut same_device = pc.phones_attached.iter().filter(|(_, attached)| attached.token_hash == sub.token_hash).map(|(id, attached)| (attached.since, *id)).collect::<Vec<_>>();
    let evicted = if same_device.len() >= SOCKETS_PER_DEVICE {
        same_device.sort();
        let oldest = same_device.first().map(|(_, id)| *id);
        if let Some(id) = oldest {
            pc.phones_attached.remove(&id);
        }
        oldest
    } else if pc.phones_attached.len() >= PHONES_PER_PC {
        return Attachment::NoRoom;
    } else {
        None
    };
    pc.phones_attached.insert(viewer_id, Attached { token_hash: sub.token_hash.clone(), since: Instant::now() });
    Attachment::Added { pc_post: pc.post.clone(), evicted }
}

/// Tells the socket a newer one from the same device replaced, and the PC that it left.
pub(crate) fn evict_sockets(state: &Switchboard, pc_id: Uuid, pc_post: &Postbox, evicted: Option<Uuid>) {
    let Some(viewer_id) = evicted else { return };
    note_kicked(state, viewer_id, pc_id);
    if let Some(phone_post) = state.phones.get(&viewer_id).map(|viewer| viewer.post.clone()) {
        phone_post.say_about(pc_id, &ServerMsg::PcErr { pc_id, code: "replaced" });
    }
    pc_post.say_about(viewer_id, &ServerMsg::ViewerLeft { viewer_id });
}

/// A kicked subscription isn't attached again until the phone subscribes afresh.
pub(crate) fn note_kicked(state: &Switchboard, viewer_id: Uuid, pc_id: Uuid) {
    let Some(mut viewer) = state.phones.get_mut(&viewer_id) else { return };
    if let Some(sub) = viewer.subscriptions.get_mut(&pc_id) {
        sub.kicked = true;
    }
}

pub(crate) fn forget_refusal(state: &Switchboard, pc_id: Uuid, viewer_id: Uuid) {
    if let Some(mut viewer) = state.phones.get_mut(&viewer_id) {
        viewer.refused_since.remove(&pc_id);
    }
}

/// Introduces a newly attached pair: the phone hears the PC is online, the PC hears who joined.
pub(crate) fn introduce(phone_post: &Postbox, pc_post: &Postbox, pc_id: Uuid, viewer_id: Uuid, sub: &FollowEntry) {
    phone_post.say_about(pc_id, &ServerMsg::PcOnline { pc_id });
    pc_post.say_about(viewer_id, &ServerMsg::ViewerJoined { viewer_id, device_id: sub.device_id, token_hash: &sub.token_hash });
}

/// Attaches a subscriber if the PC will take it now; true when that newly happened.
pub(crate) fn recheck_phone(state: &Switchboard, pc_id: Uuid, viewer_id: Uuid) -> bool {
    let found = state.phones.get(&viewer_id).and_then(|viewer| Some((viewer.subscriptions.get(&pc_id)?.clone(), viewer.post.clone())));
    let Some((sub, phone_post)) = found else {
        // The phone left or stopped following; tidy up after it.
        forget_follower(state, pc_id, viewer_id);
        detach_phone(state, viewer_id, pc_id);
        return false;
    };
    if sub.kicked {
        return false;
    }
    match attach_phone(state, pc_id, viewer_id, &sub) {
        Attachment::Added { pc_post, evicted } => {
            forget_refusal(state, pc_id, viewer_id);
            evict_sockets(state, pc_id, &pc_post, evicted);
            introduce(&phone_post, &pc_post, pc_id, viewer_id, &sub);
            true
        }
        Attachment::Gone(pc_post) => {
            phone_post.say_about(pc_id, &ServerMsg::PcOffline { pc_id });
            pc_post.say_about(viewer_id, &ServerMsg::ViewerLeft { viewer_id });
            let_waiting_in(state, pc_id);
            false
        }
        Attachment::Denied { unauthorized: true } => {
            let refused_for = count_refusal(state, pc_id, viewer_id);
            if refused_for >= state.config.stale_follow {
                forget_follower(state, pc_id, viewer_id);
            }
            false
        }
        Attachment::Present(_) | Attachment::NoRoom | Attachment::Denied { unauthorized: false } => false,
    }
}

/// Records that the PC refused this phone, returning how long it's been refusing. A phone already
/// holding `REFUSAL_LIMIT` refusals counts as refused forever.
pub(crate) fn count_refusal(state: &Switchboard, pc_id: Uuid, viewer_id: Uuid) -> Duration {
    let now = Instant::now();
    let Some(mut viewer) = state.phones.get_mut(&viewer_id) else { return Duration::ZERO };
    if let Some(&since) = viewer.refused_since.get(&pc_id) {
        return now.duration_since(since);
    }
    if viewer.refused_since.len() >= REFUSAL_LIMIT {
        return Duration::MAX;
    }
    viewer.refused_since.insert(pc_id, now);
    Duration::ZERO
}

/// Once a PC has room again, attaches the followers still waiting for it, longest-waiting first,
/// until it's full (one replacing its own device's socket takes no extra room).
pub(crate) fn let_waiting_in(state: &Switchboard, pc_id: Uuid) {
    let is_attached = |viewer_id: &Uuid| state.pcs.get(&pc_id).is_some_and(|pc| pc.phones_attached.contains_key(viewer_id));
    let waiting_since = |viewer_id: Uuid| {
        let viewer = state.phones.get(&viewer_id)?;
        let sub = viewer.subscriptions.get(&pc_id).filter(|sub| !sub.kicked)?;
        Some((sub.since, viewer_id))
    };
    let mut queue: Vec<(Instant, Uuid)> = followers_of(state, pc_id).into_iter().filter(|viewer_id| !is_attached(viewer_id)).filter_map(waiting_since).collect();
    queue.sort();
    for (_, viewer_id) in queue {
        let full = state.pcs.get(&pc_id).is_none_or(|pc| pc.phones_attached.len() >= PHONES_PER_PC);
        if full {
            return;
        }
        recheck_phone(state, pc_id, viewer_id);
    }
}

/// The phones following a PC, attached or not.
pub(crate) fn followers_of(state: &Switchboard, pc_id: Uuid) -> Vec<Uuid> {
    state.followers.get(&pc_id).map_or_else(Vec::new, |set| set.iter().copied().collect())
}

pub(crate) fn forget_follower(state: &Switchboard, pc_id: Uuid, viewer_id: Uuid) {
    if let Some(mut followers) = state.followers.get_mut(&pc_id) {
        followers.remove(&viewer_id);
    }
    state.followers.remove_if(&pc_id, |_, followers| followers.is_empty());
}

/// Detaches a phone from a PC, telling the PC and letting a waiting phone in.
pub(crate) fn detach_phone(state: &Switchboard, viewer_id: Uuid, pc_id: Uuid) {
    let pc_post = state.pcs.get_mut(&pc_id).and_then(|mut pc| pc.phones_attached.remove(&viewer_id).map(|_| pc.post.clone()));
    let Some(pc_post) = pc_post else { return };
    pc_post.say_about(viewer_id, &ServerMsg::ViewerLeft { viewer_id });
    let_waiting_in(state, pc_id);
}
