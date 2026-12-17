//! The JSON control messages, both ways, and the checks on the values inside them.

use super::*;

/// A control message from a PC or a phone. Types are snake_case, fields camelCase.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub(crate) enum ClientMsg {
    PcHello {
        pc_id: Uuid,
        pc_secret_hash: String,
        #[serde(default)]
        allowed_tokens: Vec<String>,
        #[serde(default)]
        proto: Option<u32>,
        #[serde(default)]
        app: Option<String>,
    },
    PcTokens {
        allowed_tokens: Vec<String>,
    },
    PairOpen {
        pair_id: String,
        #[serde(default)]
        manual_code: Option<String>,
    },
    PairClose {
        pair_id: String,
    },
    PairExtend {
        pair_id: String,
    },
    PairMsg {
        pair_id: String,
        viewer_id: Uuid,
        data: String,
    },
    KickViewer {
        viewer_id: Uuid,
        #[serde(default)]
        code: Option<String>,
    },
    PairJoin {
        pair_id: String,
        data: String,
        #[serde(default)]
        proto: Option<u32>,
    },
    Subscribe {
        pcs: Vec<serde_json::Value>,
        #[serde(default)]
        proto: Option<u32>,
    },
    Unsubscribe {
        pc_id: Uuid,
    },
    Ping,
}

impl ClientMsg {
    /// Messages after which a socket may have something to do again (so its idle clock restarts).
    pub(crate) fn can_change_activity(&self) -> bool {
        matches!(self, Self::PcTokens { .. } | Self::PairOpen { .. } | Self::PairJoin { .. } | Self::Subscribe { .. })
    }

    /// Messages counted against the control rate. A first `subscribe` is free: it's how a phone
    /// registers.
    pub(crate) fn throttled(&self, role: Side) -> bool {
        match self {
            Self::PcTokens { .. } | Self::PairOpen { .. } => true,
            Self::Subscribe { .. } => !matches!(role, Side::Unknown),
            _ => false,
        }
    }
}

/// One PC a phone wants to follow, from a `subscribe`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SubItem {
    pub(crate) pc_id: Uuid,
    pub(crate) device_id: Uuid,
    pub(crate) room_token: String,
    #[serde(default)]
    pub(crate) restart: bool,
}

/// A control message to a PC or a phone, in the same style.
#[derive(Serialize)]
#[serde(tag = "t", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub(crate) enum ServerMsg<'a> {
    PcReady {
        pc_id: Uuid,
    },
    PcOnline {
        pc_id: Uuid,
    },
    PcOffline {
        pc_id: Uuid,
    },
    PcErr {
        pc_id: Uuid,
        code: &'a str,
    },
    ViewerJoined {
        viewer_id: Uuid,
        device_id: Uuid,
        token_hash: &'a str,
    },
    ViewerLeft {
        viewer_id: Uuid,
    },
    PairJoined {
        pair_id: &'a str,
        viewer_id: Uuid,
        data: &'a str,
    },
    PairMsg {
        pair_id: &'a str,
        data: &'a str,
    },
    PairOpened {
        pair_id: &'a str,
    },
    PairLeft {
        pair_id: &'a str,
        viewer_id: Uuid,
    },
    PcTokensOk,
    PairErr {
        code: &'a str,
    },
    Err {
        code: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        pair_id: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        min: Option<&'a str>,
    },
    Pong,
}

/// A plain `error_msg` with just its code.
pub(crate) fn error_msg(code: &str) -> ServerMsg<'_> {
    ServerMsg::Err { code, pair_id: None, min: None }
}

/// The one PC id a PC may claim: the first 16 bytes of the SHA-256 of its secret hash. Every paired
/// device knows the id, so knowing it mustn't be enough to take the PC's place while it's away.
pub fn pc_id_from_hash(secret_hash_hex: &str) -> Uuid {
    let digest = Sha256::digest(secret_hash_hex.as_bytes());
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    Uuid::from_bytes(id)
}

pub fn hex_sha256(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

/// 64 hex digits: a SHA-256 written out.
pub(crate) fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The token hashes a PC sends, lowercased, with anything malformed dropped and at most
/// `DEVICES_PER_PC` kept.
pub(crate) fn tokens_of(raw: Vec<String>) -> HashSet<String> {
    raw.into_iter().take(DEVICES_PER_PC).map(|token| token.to_ascii_lowercase()).filter(|token| is_hex64(token)).collect()
}

/// A pairing id is 16 to 64 hex digits, lowercased. That's longer than any typed code (12 at most),
/// so the two can't be confused and a typed code always goes through `typed_codes`.
pub(crate) fn clean_pair_id(raw: &str) -> Option<String> {
    let id = raw.trim().to_ascii_lowercase();
    let well_formed = (16..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit());
    well_formed.then_some(id)
}

/// A typed code with everything but letters and digits removed, uppercased: 6 to 12 characters.
pub(crate) fn clean_manual_code(raw: &str) -> Option<String> {
    let code: String = raw.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_uppercase()).collect();
    (6..=12).contains(&code.len()).then_some(code)
}

/// A message's payload size.
pub(crate) fn frame_len(msg: &Message) -> usize {
    match msg {
        Message::Text(text) => text.len(),
        Message::Binary(bytes) | Message::Ping(bytes) | Message::Pong(bytes) => bytes.len(),
        Message::Close(_) => 0,
    }
}
