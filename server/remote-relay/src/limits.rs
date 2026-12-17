//! Rate limiting: token buckets, decaying averages, and fair shares between nested address groups.

use super::*;

/// A token bucket over bytes and messages together. Both refill continuously up to their burst.
pub(crate) struct Allowance {
    pub(crate) limit: RateRule,
    pub(crate) bytes: f64,
    pub(crate) msgs: f64,
    pub(crate) last: Instant,
}

impl Allowance {
    /// A full bucket.
    pub(crate) fn new(limit: RateRule) -> Self {
        Self { bytes: limit.byte_burst, msgs: limit.msg_burst, limit, last: Instant::now() }
    }

    pub(crate) fn take(&mut self, bytes: usize) -> bool {
        self.spend(bytes, Instant::now())
    }

    /// Adds what accrued since the last look.
    pub(crate) fn refill(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.bytes = self.limit.byte_burst.min(self.bytes + elapsed * self.limit.byte_rate);
        self.msgs = self.limit.msg_burst.min(self.msgs + elapsed * self.limit.msg_rate);
    }

    /// A message bigger than a whole burst costs one burst, so it can still pass on a full bucket.
    fn cost(&self, bytes: usize) -> f64 {
        self.limit.byte_burst.min(bytes as f64)
    }

    /// Takes one message of `bytes` if there's room for it; false, taking nothing, if not.
    pub(crate) fn spend(&mut self, bytes: usize, now: Instant) -> bool {
        self.refill(now);
        let cost = self.cost(bytes);
        let room = self.bytes >= cost && self.msgs >= 1.0;
        if room {
            self.bytes -= cost;
            self.msgs -= 1.0;
        }
        room
    }

    /// How long until a message of `bytes` would fit, capped at `THROTTLE_STEP_LIMIT`.
    pub(crate) fn wait_at(&mut self, bytes: usize, now: Instant) -> Duration {
        self.refill(now);
        let short_bytes = (self.cost(bytes) - self.bytes).max(0.0);
        let short_msgs = (1.0 - self.msgs).max(0.0);
        let seconds = (short_bytes / self.limit.byte_rate).max(short_msgs / self.limit.msg_rate);
        Duration::from_secs_f64(seconds.min(THROTTLE_STEP_LIMIT.as_secs_f64()))
    }

    /// Charges a message that's going through regardless, letting the bucket go into debt (down to
    /// minus one burst), which later messages then wait off.
    pub(crate) fn charge_at(&mut self, bytes: usize, now: Instant) {
        self.refill(now);
        self.bytes = (-self.limit.byte_burst).max(self.bytes - bytes as f64);
        self.msgs = (-self.limit.msg_burst).max(self.msgs - 1.0);
    }
}

/// A sum that fades by a factor of e every second: a smooth measure of recent activity.
pub(crate) struct Decay {
    pub(crate) value: f64,
    pub(crate) at: Instant,
}

impl Default for Decay {
    fn default() -> Self {
        Self { value: 0.0, at: Instant::now() }
    }
}

impl Decay {
    /// The value as of `now`.
    pub(crate) fn at(&mut self, now: Instant) -> f64 {
        let elapsed = now.saturating_duration_since(self.at).as_secs_f64();
        self.value *= (-elapsed).exp();
        self.at = now;
        self.value
    }

    pub(crate) fn add(&mut self, amount: f64, now: Instant) {
        self.value = self.at(now) + amount;
    }
}

/// Whether one of `siblings` using `rate` stays within an even split of `limit`.
pub(crate) fn fair_share(rate: f64, siblings: usize, limit: f64) -> bool {
    rate * siblings.max(1) as f64 <= limit
}

/// What an address group has been sending, and how many narrower groups share it.
pub(crate) struct Inflow {
    pub(crate) bucket: Allowance,
    pub(crate) recent: Decay,
    pub(crate) children: usize,
}

impl Inflow {
    pub(crate) fn new(limit: RateRule) -> Self {
        Self { bucket: Allowance::new(limit), recent: Decay::default(), children: 0 }
    }

    pub(crate) fn recent_at(&mut self, now: Instant) -> f64 {
        self.recent.at(now)
    }

    pub(crate) fn charge_at(&mut self, bytes: usize, now: Instant) {
        self.bucket.charge_at(bytes, now);
        self.recent.add(bytes as f64, now);
    }

    /// A child sending at `child` bytes per second is within its fair part of this group.
    pub(crate) fn fair_for(&self, child: f64) -> bool {
        fair_share(child, self.children, self.bucket.limit.byte_rate)
    }
}

/// Whether a new connection has to wait. `known` lists the address groups from narrowest to
/// widest, None for a group not seen yet. A wider group only holds up a newcomer whose narrower
/// group has been connecting beyond its fair share (an unseen one counts as one more sibling, judged
/// by the group's arrivals), so neighbours don't use up each other's allowance.
pub(crate) fn out_of_connects(known: &[Option<Arc<Group>>], now: Instant) -> bool {
    // What the next narrower group has tried lately: None before the first group, Some(None) for
    // a group that doesn't exist yet.
    let mut narrower: Option<Option<f64>> = None;
    for entry in known {
        let Some(group) = entry else {
            narrower = Some(None);
            continue;
        };
        let siblings = group.inflow().children;
        let mut slot = group.attempts();
        let limit = slot.connect_tokens.limit.msg_rate;
        let within_share = match narrower {
            None => false,
            Some(Some(tried)) => fair_share(tried, siblings, limit),
            Some(None) => fair_share(slot.arrivals.at(now), siblings + 1, limit),
        };
        if !within_share && slot.connect_tokens.wait_at(0, now) > Duration::ZERO {
            return true;
        }
        narrower = Some(Some(slot.tried.at(now)));
    }
    false
}

/// How long a message of `len` bytes has to wait for its address groups (narrowest first). As
/// with open_sockets, a wider group only holds back a narrower one that's past its fair share.
pub(crate) fn inflow_wait(groups: &[Arc<Group>], len: usize, now: Instant) -> Duration {
    let mut narrower: Option<f64> = None;
    for group in groups {
        let mut rate = group.inflow();
        let within_share = narrower.is_some_and(|recent| rate.fair_for(recent));
        if !within_share {
            let wait = rate.bucket.wait_at(len, now);
            if wait > Duration::ZERO {
                return wait;
            }
        }
        narrower = Some(rate.recent_at(now));
    }
    Duration::ZERO
}

/// Charges a message to every address group it came through.
pub(crate) fn charge_inflow(groups: &[Arc<Group>], len: usize, now: Instant) {
    groups.iter().for_each(|group| group.inflow().charge_at(len, now));
}
