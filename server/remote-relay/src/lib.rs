//! Cobra's Remote relay: an in-memory WebSocket switchboard between PCs and their paired
//! phones.
//!
//! It never writes anything to disk and never sees plaintext: PCs and phones seal everything end
//! to end, and the relay only moves the sealed frames between sockets that have proved they belong
//! together. It also hosts the brief pairing rooms (two minutes) where a new phone meets its PC.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket};
use axum::extract::{ConnectInfo, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use dashmap::DashMap;
use dashmap::mapref::entry::Entry;
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc::error::TryRecvError;
use tokio::sync::{Notify, mpsc};
use tracing::{debug, info, warn};
use uuid::Uuid;

mod addresses;
mod config;
mod handlers;
mod socket;
mod budget;
mod post;
mod streams;
mod http;
mod limits;
mod messages;
mod pairing;
mod routing;
mod state;
#[cfg(test)]
mod tests;

pub(crate) use addresses::*;
pub use addresses::ip_bucket;
pub use config::{RateRule, RelaySettings, read_version};
pub use http::router;
pub use messages::{pc_id_from_hash, hex_sha256};
pub use state::Switchboard;
pub(crate) use socket::*;
pub(crate) use budget::*;
pub(crate) use post::*;
pub(crate) use streams::*;
pub(crate) use limits::*;
pub(crate) use messages::*;
pub(crate) use pairing::*;
pub(crate) use routing::*;
pub(crate) use state::*;


// Wire limits and protocol.

/// The oldest protocol version accepted in `pc_hello`, `follow_pcs` and `join_pairing`.
pub const OLDEST_PROTOCOL: u32 = 2;
/// The biggest binary frame a PC may send, header included; bigger ones get `frame_too_large`.
pub const PC_FRAME_LIMIT: usize = 256 * 1024;
/// The same for a phone, which only sends commands and handshakes.
pub const PHONE_FRAME_LIMIT: usize = 64 * 1024;
/// The biggest text (control) message; bigger ones get `frame_too_large`.
pub const TEXT_FRAME_LIMIT: usize = 32 * 1024;
/// The hard WebSocket limit: past it the socket ends rather than getting `frame_too_large`. Just
/// above `PC_FRAME_LIMIT`, so a half-sent message can't hold much memory.
pub const WS_MESSAGE_LIMIT: usize = PC_FRAME_LIMIT + 1024;
/// The version byte of a routed frame, laid out as `[0x01][target id, 16 bytes][sealed bytes]`.
pub const FRAME_VERSION: u8 = 0x01;
const FRAME_HEADER_LEN: usize = 1 + 16;
const SOCKET_BUFFER: usize = 16 * 1024;

// Who may connect to whom.

/// PCs one phone socket may follow at once.
pub const FOLLOW_LIMIT: usize = 16;
/// Phone sockets attached to one PC at once.
pub const PHONES_PER_PC: usize = 16;
/// Sockets of one device (one room token) on a PC; a newer one replaces the oldest.
pub const SOCKETS_PER_DEVICE: usize = 3;
/// Device token hashes one PC may register.
pub const DEVICES_PER_PC: usize = 64;
/// `too_many` answers sent for one `follow_pcs`.
const REFUSED_REPLY_LIMIT: usize = 64;
/// PCs a phone can be waiting on while they refuse it.
const REFUSAL_LIMIT: usize = 4 * FOLLOW_LIMIT;
/// Frames for PCs a phone isn't attached to, per window, before it's closed.
const STRAY_WINDOW: Duration = Duration::from_secs(10);
const STRAY_LIMIT: u32 = 64;
/// Reasons a PC may give a phone it drops; anything else reads as offline.
const TOLD_KICK_CODES: [&str; 2] = ["paused", "device_sessions"];

// Pairing.

/// How long a pairing room stays open.
pub const PAIR_ROOM_LIFE: Duration = Duration::from_secs(120);
/// How long a PC gives a phone it approved to confirm (`pair_extend`), at most this past `PAIR_ROOM_LIFE`.
pub const PAIR_CONFIRM_TIME: Duration = Duration::from_secs(60);
/// The biggest `data` in a `join_pairing` or `pair_msg`; bigger ones get `frame_too_large`.
pub const PAIR_DATA_LIMIT: usize = 8 * 1024;
/// Joins one room takes before it answers `busy`.
const ROOM_JOIN_LIMIT: u8 = 4;
/// Pairing attempts per address, and per IPv6 /48, per window.
const PAIR_ATTEMPT_WINDOW: Duration = Duration::from_secs(60);
const PAIR_ATTEMPT_LIMIT: u32 = 30;
const PAIR_ATTEMPT_LIMIT_V6_48: u32 = 60;
/// Wrong typed codes per window across the relay; once they're used up, new typed-code joins are refused.
const TYPED_MISS_WINDOW: Duration = Duration::from_secs(60);
pub const TYPED_MISS_LIMIT: u32 = 600;
/// The most of `TYPED_MISS_LIMIT` (one part in this many) a single IPv4 /24 or IPv6 /32 can use.
pub const TYPED_MISS_SHARE: u32 = 16;

// Queues, budgets and rates.

/// The relay's own messages one socket may have queued.
const CONTROL_QUEUE_BYTES: usize = 64 * 1024;
/// Counted on top of each queued message's size.
const PER_MESSAGE_COST: usize = 256;
/// How long a shedding ranking is reused.
const RANKING_REUSE: Duration = Duration::from_millis(5);
/// Queues tried per shedding, and the most shed at once.
const TRIM_TRIES: usize = 8;
const TRIM_CHUNK: usize = PC_FRAME_LIMIT;
/// `rate_limited` is said at most this often.
const RATE_NOTICE_GAP: Duration = Duration::from_secs(1);
/// The longest single wait while throttling.
const THROTTLE_STEP_LIMIT: Duration = Duration::from_secs(1);

// Address groups.

/// Address groups tracked per allowed connection, before empty ones are pruned.
const GROUPS_PER_SOCKET: usize = 16;
/// Pruning happens at most this often.
const PRUNE_EVERY: Duration = Duration::from_secs(1);
/// An empty group is forgotten after this long.
const GROUP_FORGET_AFTER: Duration = Duration::from_secs(60);

/// Closes expired pairing rooms and forgets stale counters every half minute.
pub fn start_sweeper(state: Switchboard) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_secs(30));
        loop {
            every.tick().await;
            state.sweep();
        }
    });
}

/// Resolves on Ctrl+C, or SIGTERM where there is one (`docker stop` sends SIGTERM).
async fn stop_requested() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
    warn!("shutting down voidmanager-remote-relay");
}

/// Listens on `addr` and serves until told to stop.
pub async fn serve(addr: SocketAddr, state: Switchboard) -> std::io::Result<()> {
    start_sweeper(state.clone());
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let config = &state.config;
    info!(%addr, total_socket_limit = config.total_socket_limit, per_address_limit = config.per_address_limit, proxies_trusted = ?config.proxies_trusted, "voidmanager-remote-relay listening");
    let service = router(state).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, service).with_graceful_shutdown(stop_requested()).await
}
