//! Addresses and the groups they fall into, which caps and rates are counted by.

use super::*;

/// An address with all but its first `bits` cleared, and the prefix length.
pub(crate) fn v4_prefix(v4: std::net::Ipv4Addr, bits: u8) -> (IpAddr, u8) {
    let mask = u32::MAX.checked_shl(32 - u32::from(bits)).unwrap_or(0);
    (IpAddr::V4((u32::from(v4) & mask).into()), bits)
}

/// The same for IPv6.
pub(crate) fn v6_prefix(v6: Ipv6Addr, bits: u8) -> IpAddr {
    let mask = u128::MAX.checked_shl(128 - u32::from(bits)).unwrap_or(0);
    IpAddr::V6((u128::from(v6) & mask).into())
}

/// The key one client's open_sockets and rates are counted under: its IPv4 address, or its IPv6 /64.
pub fn ip_bucket(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => v6_prefix(v6, 64),
        v4 @ IpAddr::V4(_) => v4,
    }
}

/// An address's IPv6 /48, or None for IPv4.
pub(crate) fn v6_prefix_48(ip: IpAddr) -> Option<IpAddr> {
    let IpAddr::V6(v6) = ip.to_canonical() else { return None };
    Some(v6_prefix(v6, 48))
}

/// The wider network: an IPv4 /24 or an IPv6 /32.
pub(crate) fn network_of(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4_prefix(v4, 24).0,
        IpAddr::V6(v6) => v6_prefix(v6, 32),
    }
}

/// Counts a pairing attempt from `key` against `max` per `PAIR_ATTEMPT_WINDOW`; false once it's used up.
pub(crate) fn count_pair_try(map: &DashMap<IpAddr, (Instant, u32)>, key: IpAddr, max: u32) -> bool {
    let now = Instant::now();
    let mut window = map.entry(key).or_insert((now, 0));
    let (started, used) = &mut *window;
    if now.duration_since(*started) >= PAIR_ATTEMPT_WINDOW {
        (*started, *used) = (now, 0);
    }
    if *used >= max {
        return false;
    }
    *used += 1;
    true
}

/// A rate multiplied by `k`, kept finite.
pub(crate) fn scaled(rate: RateRule, k: f64) -> RateRule {
    let times = |value: f64| (value * k).min(f64::MAX);
    RateRule { byte_rate: times(rate.byte_rate), byte_burst: times(rate.byte_burst), msg_rate: times(rate.msg_rate), msg_burst: times(rate.msg_burst) }
}

/// One connection's place in the relay-wide count and in each address group it belongs to,
/// narrowest first.
pub(crate) struct Spot {
    pub(crate) open_sockets: Arc<AtomicUsize>,
    pub(crate) groups: Vec<Arc<Group>>,
    pub(crate) released: AtomicBool,
}

impl Spot {
    /// Gives the place up, once. A group whose last connection this was stops counting as a child of
    /// the next wider group.
    pub(crate) fn release(&self) {
        if self.released.swap(true, Ordering::AcqRel) {
            return;
        }
        let now = Instant::now();
        let mut narrower_emptied = false;
        for group in &self.groups {
            if narrower_emptied {
                let mut rate = group.inflow();
                rate.children = rate.children.saturating_sub(1);
            }
            group.attempts().last_seen = now;
            narrower_emptied = group.sockets_open.fetch_sub(1, Ordering::AcqRel) == 1;
        }
        self.open_sockets.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Holds a connection's spot for as long as the socket lives.
pub(crate) struct SocketTicket {
    pub(crate) spot: Arc<Spot>,
    pub(crate) ip: IpAddr,
    pub(crate) prefix: Option<IpAddr>,
    pub(crate) net: IpAddr,
}

impl Drop for SocketTicket {
    fn drop(&mut self) {
        self.spot.release();
    }
}
