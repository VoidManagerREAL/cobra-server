//! Sending to a socket: the handle the relay by_peer through, the receiving end the writer drains,
//! and the writer itself.

use super::*;

/// The writer's end: the relay's own messages arrive on `rx`, peer messages through `channels`.
pub(crate) struct Inbox {
    pub(crate) rx: mpsc::UnboundedReceiver<Queued>,
    pub(crate) channels: Arc<Channels>,
    pub(crate) trimmer: Arc<Shedder>,
    pub(crate) key: Uuid,
}

impl Inbox {
    /// The next message, when it was queued, and whether it came from a peer.
    pub(crate) async fn next(&mut self) -> Option<(Message, Instant, bool)> {
        let ((message, charge), from_peer) = self.pop().await?;
        Some((message, charge.queued_at, from_peer))
    }

    /// Relay messages go first; peer messages follow in rotation. None once the socket is done.
    pub(crate) async fn pop(&mut self) -> Option<(Queued, bool)> {
        loop {
            match self.rx.try_recv() {
                Ok(own) => return Some((own, false)),
                Err(TryRecvError::Disconnected) => return None,
                Err(TryRecvError::Empty) => {}
            }
            if let Some(from_peer) = self.channels.pop() {
                return Some((from_peer, true));
            }
            tokio::select! {
                biased;
                own = self.rx.recv() => return own.map(|own| (own, false)),
                () = self.channels.ready.notified() => {}
            }
        }
    }
}

impl Drop for Inbox {
    fn drop(&mut self) {
        self.channels.close();
        self.trimmer.by_peer.remove(&self.key);
    }
}

/// How the relay sends to a socket. Cloned freely; every clone by_peer to the same writer.
#[derive(Clone)]
pub(crate) struct Postbox {
    pub(crate) tx: mpsc::UnboundedSender<Queued>,
    pub(crate) channels: Arc<Channels>,
    pub(crate) trimmer: Arc<Shedder>,
}

impl Postbox {
    /// A new socket's sending side and its writer's end, registered for shedding.
    pub(crate) fn new(state: &Switchboard, spot: Arc<Spot>) -> (Self, Inbox) {
        let (tx, rx) = mpsc::unbounded_channel();
        let config = &state.config;
        let gauge = Meter {
            socket: AtomicUsize::new(0),
            socket_limit: config.socket_queue_bytes,
            groups: spot.groups.iter().rev().cloned().collect(),
            global: state.bytes_waiting.clone(),
            global_limit: config.total_queue_bytes,
            control: AtomicUsize::new(0),
            control_total: state.control_queued.clone(),
        };
        let channels = Arc::new(Channels {
            streams: Mutex::new(FairQueue::default()),
            trimmable: AtomicUsize::new(0),
            ready: Notify::new(),
            activity: Notify::new(),
            gauge: Arc::new(gauge),
            stopped: AtomicBool::new(false),
            stop: Notify::new(),
            spot,
            opened: Instant::now(),
            heard: AtomicU64::new(0),
            rank_stale: state.trimmer.rank_stale.clone(),
        });
        let key = Uuid::new_v4();
        state.trimmer.by_peer.insert(key, channels.clone());
        let trimmer = state.trimmer.clone();
        let post = Self { tx, channels: channels.clone(), trimmer: trimmer.clone() };
        (post, Inbox { rx, channels, trimmer, key })
    }

    /// Queues a routed message against the socket's and the relay's budgets. A message from a peer
    /// may push out a bigger peer stream on this socket, or the busiest by_peer relay-wide. False
    /// if it didn't fit.
    pub(crate) fn push(&self, msg: Message, peer: Option<Uuid>) -> bool {
        let cost = frame_len(&msg) + PER_MESSAGE_COST;
        let gauge = &self.channels.gauge;
        let fits_socket = || reserve(&gauge.socket, cost, gauge.socket_limit);
        let socket_ok = fits_socket() || peer.is_some_and(|peer| self.channels.shed_for(peer, cost) && fits_socket());
        if !socket_ok {
            return false;
        }
        let fits_relay = || reserve(&gauge.global, cost, gauge.global_limit);
        let relay_ok = fits_relay() || (peer.is_some() && self.trimmer.make_room(&self.channels, cost) && fits_relay());
        if !relay_ok {
            gauge.socket.fetch_sub(cost, Ordering::AcqRel);
            return false;
        }
        self.enqueue(msg, gauge.charge(MemoryBudget::Routed, cost), peer)
    }

    /// Queues a relay message against the socket's control allowance (and, when `attributed` to a
    /// peer's payload, its queue budget too).
    pub(crate) fn queue_control(&self, msg: Message, peer: Option<Uuid>, attributed: bool) -> bool {
        let cost = frame_len(&msg) + PER_MESSAGE_COST;
        let gauge = &self.channels.gauge;
        if !reserve(&gauge.control, cost, CONTROL_QUEUE_BYTES) {
            return false;
        }
        if attributed && !reserve(&gauge.socket, cost, gauge.socket_limit) {
            gauge.control.fetch_sub(cost, Ordering::AcqRel);
            return false;
        }
        let budget = if attributed { MemoryBudget::Payload } else { MemoryBudget::Relay };
        self.enqueue(msg, gauge.charge(budget, cost), peer)
    }

    /// Hands a charged message to the writer: straight through without a peer, else into that peer's stream.
    pub(crate) fn enqueue(&self, msg: Message, charge: Charge, peer: Option<Uuid>) -> bool {
        match peer {
            None => self.tx.send((msg, charge)).is_ok(),
            Some(peer) => {
                let queued = self.channels.queue(peer, (msg, charge));
                if queued {
                    self.channels.ready.notify_one();
                }
                queued
            }
        }
    }

    pub(crate) fn routed(&self, peer: Uuid, msg: Message) -> bool {
        self.push(msg, Some(peer))
    }

    pub(crate) fn control(&self, msg: Message) {
        self.queue_control(msg, None, false);
    }

    /// A relay message as JSON.
    pub(crate) fn say(&self, msg: &ServerMsg<'_>) {
        if let Some(text) = to_text(msg) {
            self.control(text);
        }
    }

    /// A pairing payload relayed from a peer, which counts against this socket's queue budget.
    pub(crate) fn forward(&self, msg: &ServerMsg<'_>) {
        if let Some(text) = to_text(msg) {
            self.queue_control(text, None, true);
        }
    }

    /// A relay message about `peer`, queued in that peer's stream so it stays in order with its
    /// frames. The socket's activity may have changed.
    pub(crate) fn say_about(&self, peer: Uuid, msg: &ServerMsg<'_>) {
        if let Some(text) = to_text(msg) {
            self.queue_control(text, Some(peer), false);
        }
        self.channels.activity.notify_one();
    }

    /// An `error_msg` with just a code.
    pub(crate) fn flag(&self, code: &str) {
        self.say(&error_msg(code));
    }

    pub(crate) fn close(&self) {
        self.control(Message::Close(None));
    }
}

fn to_text(msg: &ServerMsg<'_>) -> Option<Message> {
    serde_json::to_string(msg).ok().map(|text| Message::Text(text.into()))
}

/// Writes queued messages until the socket closes, a write fails or stalls, or the relay kills it.
/// A peer message that waited past `queue_max_age` is dropped; a relay message that did means
/// the socket isn't reading, so it's closed.
pub(crate) async fn write_loop(mut sink: SplitSink<WebSocket, Message>, mut inbox: Inbox, send_deadline: Duration, queue_max_age: Duration) {
    let channels = inbox.channels.clone();
    let pump = async {
        while let Some((msg, queued_at, from_peer)) = inbox.next().await {
            let stale = queued_at.elapsed() > queue_max_age;
            if stale && from_peer {
                continue;
            }
            if stale {
                debug!("closing a socket that reads too slowly");
                return;
            }
            let closing = matches!(msg, Message::Close(_));
            let written = tokio::time::timeout(send_deadline, sink.send(msg)).await;
            if closing || !matches!(written, Ok(Ok(()))) {
                return;
            }
        }
    };
    let stopped = tokio::select! {
        () = pump => false,
        () = channels.stop.notified() => true,
    };
    drop(inbox);
    if !stopped {
        let _ = tokio::time::timeout(send_deadline, sink.close()).await;
    }
}
