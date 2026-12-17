//! Pairing rooms: short-lived meeting points where a PC and a new phone swap sealed pairing
//! messages, found by pairing id (from a QR code) or by a typed code.

use super::*;

/// The room `raw` points at, if it's open, and whether `raw` was a typed code (failed typed codes
/// are counted, since they can be guessed; pairing ids can't).
pub(crate) fn find_room(state: &Switchboard, raw: &str) -> (Option<String>, bool) {
    if let Some(id) = clean_pair_id(raw) {
        let open = state.rooms.contains_key(&id);
        return (open.then_some(id), false);
    }
    match clean_manual_code(raw) {
        Some(code) => (state.typed_codes.get(&code).map(|owner| owner.pair_id.clone()), true),
        None => (None, false),
    }
}

/// Opens (or reopens) a room for `pc_id`, with its typed code if it has one. False when the id
/// belongs to another PC's room, or the code is held by another PC's live room; in the latter case
/// the room just opened is taken down again.
pub(crate) fn open_room(state: &Switchboard, pc_id: Uuid, link_id: Uuid, pair_id: &str, manual: Option<String>) -> bool {
    let opened = Instant::now();
    let room = PairRoom { pc_id, pc_conn_id: link_id, manual_code: manual.clone(), opened, closes_at: opened + PAIR_ROOM_LIFE, viewer_id: None, joins: 0 };
    let previous = match state.rooms.entry(pair_id.to_owned()) {
        Entry::Occupied(mut existing) if existing.get().pc_id == pc_id => Some(existing.insert(room)),
        Entry::Occupied(_) => return false,
        Entry::Vacant(slot) => {
            slot.insert(room);
            None
        }
    };
    if let Some(previous) = previous {
        after_room_closed(state, pair_id, previous);
    }
    let Some(code) = manual else { return true };
    let owner = CodeOwner { pair_id: pair_id.to_owned(), pc_id };
    let claimed = match state.typed_codes.entry(code) {
        Entry::Vacant(slot) => {
            slot.insert(owner);
            true
        }
        Entry::Occupied(mut held) => {
            let current = held.get();
            // Another PC's code only blocks this one while that PC's room is still there.
            let taken = current.pc_id != pc_id && state.rooms.get(&current.pair_id).is_some_and(|room| room.pc_id == current.pc_id);
            if !taken {
                held.insert(owner);
            }
            !taken
        }
    };
    if !claimed {
        state.rooms.remove_if(pair_id, |_, room| room.pc_conn_id == link_id);
    }
    claimed
}

/// Gives a joined room `PAIR_CONFIRM_TIME` more, but never past `PAIR_ROOM_LIFE + PAIR_CONFIRM_TIME` from opening.
/// Only the PC connection that opened it can, and only once someone has joined.
pub(crate) fn extend_room(state: &Switchboard, pair_id: &str, link_id: Uuid) -> bool {
    let now = Instant::now();
    let Some(mut room) = state.rooms.get_mut(pair_id) else { return false };
    if room.pc_conn_id != link_id || room.viewer_id.is_none() || room.closes_at <= now {
        return false;
    }
    let ceiling = room.opened + PAIR_ROOM_LIFE + PAIR_CONFIRM_TIME;
    room.closes_at = room.closes_at.max(now + PAIR_CONFIRM_TIME).min(ceiling);
    true
}

/// Frees a typed code, if this room still holds it.
pub(crate) fn release_code(state: &Switchboard, pair_id: &str, code: Option<String>) {
    let Some(code) = code else { return };
    state.typed_codes.remove_if(&code, |_, owner| owner.pair_id == pair_id);
}

/// A room is gone: its code is freed, and a phone that had joined is told.
pub(crate) fn after_room_closed(state: &Switchboard, pair_id: &str, room: PairRoom) {
    release_code(state, pair_id, room.manual_code);
    let joined = room.viewer_id.and_then(|viewer| state.phones.get(&viewer).map(|entry| entry.post.clone()));
    if let Some(phone_post) = joined {
        phone_post.say(&ServerMsg::PairErr { code: "closed" });
        phone_post.channels.activity.notify_one();
    }
}

pub(crate) fn close_room(state: &Switchboard, pair_id: &str) {
    if let Some((_, room)) = state.rooms.remove(pair_id) {
        after_room_closed(state, pair_id, room);
    }
}

/// Removes a room only if `link_id` opened it.
pub(crate) fn close_own_room(state: &Switchboard, pair_id: &str, link_id: Uuid) {
    if let Some((_, room)) = state.rooms.remove_if(pair_id, |_, room| room.pc_conn_id == link_id) {
        after_room_closed(state, pair_id, room);
    }
}

/// Everything a closing connection leaves behind: rooms it joined or opened, its PC registration
/// and the phones following it, or its subscriptions as a phone.
pub(crate) fn cleanup(state: &Switchboard, conn: &Link) {
    for pair_id in &conn.rooms_joined {
        let left_pc = state.rooms.get_mut(pair_id).and_then(|mut room| {
            if room.viewer_id != Some(conn.id) {
                return None;
            }
            room.viewer_id = None;
            Some(room.pc_id)
        });
        let pc_post = left_pc.and_then(|pc_id| state.pcs.get(&pc_id).map(|pc| pc.post.clone()));
        if let Some(pc_post) = pc_post {
            pc_post.say(&ServerMsg::PairLeft { pair_id, viewer_id: conn.id });
        }
    }
    match conn.role {
        Side::Unknown => {}
        Side::Pc { pc_id } => {
            if let Some(pair_id) = &conn.my_room {
                close_own_room(state, pair_id, conn.id);
            }
            let Some((_, pc)) = state.pcs.remove_if(&pc_id, |_, pc| pc.link_id == conn.id) else { return };
            for viewer_id in pc.phones_attached.keys() {
                if let Some(phone_post) = state.phones.get(viewer_id).map(|viewer| viewer.post.clone()) {
                    phone_post.say_about(pc_id, &ServerMsg::PcOffline { pc_id });
                }
            }
            debug!(%pc_id, link_id = %conn.id, "PC disconnected");
        }
        Side::Phone => {
            let Some((_, viewer)) = state.phones.remove(&conn.id) else { return };
            for &pc_id in viewer.subscriptions.keys() {
                forget_follower(state, pc_id, conn.id);
                detach_phone(state, conn.id, pc_id);
            }
        }
    }
}
