//! The relay's limits and timeouts, with production values by default and a few overridable from
//! the environment.

use super::*;

/// Token-bucket sizes for what one connection may send.
#[derive(Clone, Copy, Debug)]
pub struct RateRule {
    pub byte_rate: f64,
    pub byte_burst: f64,
    pub msg_rate: f64,
    pub msg_burst: f64,
}

impl RateRule {
    const MIB: f64 = 1024.0 * 1024.0;

    /// A limit in MiB per second with a burst in MiB, plus messages per second and their burst.
    fn mib(per_sec: f64, burst: f64, msg_rate: f64, msg_burst: f64) -> Self {
        Self { byte_rate: per_sec * Self::MIB, byte_burst: burst * Self::MIB, msg_rate, msg_burst }
    }

    /// A limit on messages alone; their size doesn't count.
    fn messages(per_sec: f64, burst: f64) -> Self {
        Self { byte_rate: f64::MAX, byte_burst: f64::MAX, msg_rate: per_sec, msg_burst: burst }
    }
}

/// Everything the relay holds sockets to. `Default` is what production runs with.
#[derive(Clone, Debug)]
pub struct RelaySettings {
    pub hello_deadline: Duration,
    pub idle_limit: Duration,
    pub ping_every: Duration,
    pub send_deadline: Duration,
    /// A socket whose oldest queued message has waited this long isn't keeping up, and is closed.
    pub queue_max_age: Duration,
    /// How long a socket may stay with nothing to do before `no_purpose` closes it: a viewer attached
    /// to no PC, waiting for no online PC that takes its token and holding no pairing room, or a PC
    /// that takes no device token and holds no pairing room.
    pub aimless_limit: Duration,
    /// How long a subscriber the PC keeps refusing (a wrong or revoked token) stays on its wait list.
    pub stale_follow: Duration,
    /// The relay-wide cap. Once reached, a newcomer from an address group with fewer open_sockets
    /// than the biggest group takes the place of that group's newest socket.
    pub total_socket_limit: usize,
    /// The cap for one IPv4 address or IPv6 /64. When full, a newcomer replaces the address's
    /// longest-silent socket, if it's been silent for more than a ping interval and a fifth.
    pub per_address_limit: usize,
    /// The cap for an IPv6 /56, over all its /64s.
    pub per_v6_56_limit: usize,
    /// The cap for a site: an IPv4 /24 or an IPv6 /48.
    pub per_site_limit: usize,
    /// The cap for an IPv6 /32, over all its /48s.
    pub per_v6_32_limit: usize,
    /// After an address group closes a socket to get in, it can't close another for this long.
    pub evict_every: Duration,
    /// When a socket's queue is full, a routed frame makes room from the socket's largest other
    /// peer stream.
    pub socket_queue_bytes: usize,
    /// When the relay's by_peer are full, a routed frame first makes room in the largest address group
    /// holding at least as much as the receiver's own, compared where the two branch apart.
    pub total_queue_bytes: usize,
    pub pc_limit: RateRule,
    pub phone_limit: RateRule,
    /// Shared by all sockets of one IPv4 address or IPv6 /64; coarser groups get a multiple.
    pub address_limit: RateRule,
    /// `set_pc_devices`, `start_pairing` and `follow_pcs` per socket (sizes ignored).
    pub control_limit: RateRule,
    /// New open_sockets per IPv4 address or IPv6 /64 (sizes ignored). A coarser group gets this scaled
    /// by its connection cap over `per_address_limit`, and only slows a subgroup that has
    /// connected more than its share of that (subgroups not seen yet counting as one between them).
    /// That way a busy neighbour can't use up a small client's share, and hopping through fresh
    /// prefixes is still held back.
    pub connect_limit: RateRule,
    /// The oldest Cobra (`pc_hello.app`) let in, if any.
    pub oldest_app: Option<(u32, u32, u32)>,
    /// Peers besides loopback whose `X-Real-IP` header is believed.
    pub proxies_trusted: Vec<IpAddr>,
}

impl Default for RelaySettings {
    fn default() -> Self {
        let secs = Duration::from_secs;
        Self {
            hello_deadline: secs(10),
            idle_limit: secs(70),
            ping_every: secs(25),
            send_deadline: secs(10),
            queue_max_age: secs(15),
            aimless_limit: secs(30),
            stale_follow: secs(120),
            evict_every: secs(10),
            total_socket_limit: 4096,
            per_address_limit: 32,
            per_v6_56_limit: 64,
            per_site_limit: 256,
            per_v6_32_limit: 1024,
            socket_queue_bytes: 2 << 20,
            total_queue_bytes: 256 << 20,
            pc_limit: RateRule::mib(4.0, 8.0, 400.0, 800.0),
            phone_limit: RateRule::mib(0.25, 1.0, 200.0, 400.0),
            address_limit: RateRule::mib(8.0, 16.0, 1000.0, 2000.0),
            control_limit: RateRule::messages(4.0, 8.0),
            connect_limit: RateRule::messages(10.0, 20.0),
            oldest_app: None,
            proxies_trusted: Vec::new(),
        }
    }
}

impl RelaySettings {
    /// The defaults, with `RELAY_MAX_CONNS`, `RELAY_MAX_CONNS_PER_IP`, `RELAY_MIN_APP_VERSION`
    /// (`major.minor.patch`) and `RELAY_TRUSTED_PROXIES` (IP addresses, comma-separated) applied.
    /// A value that doesn't parse stops the relay at start rather than running it misconfigured.
    pub fn from_environment() -> Self {
        let mut config = Self::default();
        config.total_socket_limit = env_usize("RELAY_MAX_CONNS").unwrap_or(config.total_socket_limit);
        config.per_address_limit = env_usize("RELAY_MAX_CONNS_PER_IP").unwrap_or(config.per_address_limit);
        config.fill_group_caps();
        if let Some(raw) = env_text("RELAY_MIN_APP_VERSION") {
            let version = read_version(&raw).unwrap_or_else(|| panic!("RELAY_MIN_APP_VERSION must look like 1.4.0, got {raw:?}"));
            config.oldest_app = Some(version);
        }
        if let Ok(list) = std::env::var("RELAY_TRUSTED_PROXIES") {
            config.proxies_trusted = list.split(',').map(str::trim).filter(|item| !item.is_empty()).map(trusted_proxy).collect();
        }
        config
    }

    /// The caps of the coarser address groups, as shares of the total that never fall below one
    /// address's cap.
    fn fill_group_caps(&mut self) {
        let share = |divisor: usize| (self.total_socket_limit / divisor).max(self.per_address_limit);
        self.per_v6_56_limit = share(64);
        self.per_site_limit = share(16);
        self.per_v6_32_limit = share(4);
    }
}

fn trusted_proxy(item: &str) -> IpAddr {
    let ip: IpAddr = item.parse().unwrap_or_else(|_| panic!("RELAY_TRUSTED_PROXIES must list IP addresses, got {item:?}"));
    ip.to_canonical()
}

/// A variable that's set to something other than blanks.
fn env_text(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.trim().is_empty())
}

pub(crate) fn env_usize(name: &str) -> Option<usize> {
    let raw = std::env::var(name).ok()?;
    let parsed = raw.trim().parse().unwrap_or_else(|_| panic!("{name} must be a positive integer, got {raw:?}"));
    Some(parsed)
}

/// `major.minor.patch`; anything after a `-` or `+` is ignored.
pub fn read_version(raw: &str) -> Option<(u32, u32, u32)> {
    let numbers = raw.trim().split(['-', '+']).next()?;
    let parts: Vec<u32> = numbers.split('.').map(str::parse).collect::<Result<_, _>>().ok()?;
    match parts[..] {
        [major, minor, patch] => Some((major, minor, patch)),
        _ => None,
    }
}
