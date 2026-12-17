/**
 * The connection to every paired PC: one WebSocket per relay, an end-to-end encrypted session per
 * PC, and the lists, live pictures and commands that travel over them.
 */
import { backoffAfterClose, reconnectDelay } from "./backoff";
import { buildHandshake, bytesToUuid, concat, DIR_PC_TO_VIEWER, DIR_VIEWER_TO_PC, FRAME_DATA, FRAME_HANDSHAKE, fromB64Url, generateEphemeralEcdh, SessionCipher, uuidToBytes, verifyHandshake } from "./crypto";
import { ALL_LISTS, appendPage, Batches, type ListName, withPage } from "./lists";
import { AckBudget, inFlight, nextTargets, PREVIEW_RETRIES, PREVIEW_RPC_MS, readPicture, type PreviewTargets } from "./previews";
import type { PairedPc } from "./storage";
import type { PcConnStatus, PreviewFrame, RemoteEvent, RemotePreviewTarget, RemoteSnapshot } from "./types";
import { parseEvent, shownName } from "./validate";
import { PROTO, RELAY_PING_MS } from "./wire";

const ROUTED_VERSION = 0x01;
const ROUTED_HEADER = 1 + 16;
const MESSAGE_JSON = 0x01;
const MESSAGE_PICTURE = 0x02;

/** How often an idle session is pinged, and how long it may stay silent before it counts as lost. */
const PING_EVERY_MS = 5_000;
const SILENT_LIMIT_MS = 12_000;
/** Frames from one PC waiting to be handled; past this, more are dropped. */
const QUEUE_LIMIT = 64;
/** How long to wait for a session before trying again (doubling, three times at most). */
const FIRST_RETRY_MS = 10_000;
const SUBSCRIBE_GATHER_MS = 1_000;
/** Frames a PC shouldn't have sent, per window, before its session is ended. */
const STRIKE_PERIOD_MS = 10_000;
const STRIKE_LIMIT = 50;
/** Unreadable events per window before the session is ended. */
const BAD_EVENT_LIMIT = 5;
const BAD_EVENT_PERIOD_MS = 60_000;
/** A tab hidden this long lets go of its connections. */
const HIDDEN_GRACE_MS = 30_000;
/** Asking for a new snapshot after a lost page: at most this often, backing off to the maximum. */
const RELOAD_FIRST_MS = 2_000;
const RELOAD_MOST_MS = 60_000;
/** Tabs of one browser that may follow the same PC; the PC takes this many sessions per device. */
const TAB_SLOTS = 3;
/** Being replaced twice within this means another tab keeps taking the slot. */
const REPLACED_WINDOW_MS = 10 * 60_000;
const RPC_TIMEOUT_MS = 15_000;
const EVENT_TYPES = new Set(["snapshot", "accountsUpdated", "accountsPage", "page", "instancesUpdated", "metricsUpdated", "bulkProgress", "rpcResult", "notice", "webRtcSignal"]);

const PROBLEM = {
  pcFull: "This PC already has 16 dashboards open. This one connects as soon as one of them closes.",
  listGap: "Part of a list from this PC got lost on the way. Loading it again.",
  listTooLong: "This PC has more than 10,000 items in a list. Only the first 10,000 are shown.",
  badData: "This PC sent data this dashboard can't read. Update Cobra on the PC and reload this page.",
  badHandshake: "This PC's encryption check failed: it may run an older Cobra, or its key changed. Update Cobra on the PC, or pair it again.",
  misbehaving: "This PC kept sending data this dashboard did not ask for, so it was disconnected. Reload the page to try again.",
  replaced: "This PC is open in too many tabs of this browser, so this tab let go of it. Close one of the others and reload this page.",
};

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** What the views see of one PC. */
export type PcRuntime = {
  pc: PairedPc;
  status: PcConnStatus;
  snapshot: RemoteSnapshot | null;
  previews: Record<string, PreviewFrame>;
  lastNotice: { error: boolean; message: string; at: number } | null;
  problem: string | null;
  previewsOff: boolean;
};

/** Something the relay complained about, for the page to show. */
export type RelayIssue = { code: string; at: number };

/** A command the PC turned down, with its reason code. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/** An encrypted session with a PC: our ephemeral key and handshake, then the cipher once it answered. */
type Session = {
  pc: PairedPc;
  ephemeralPrivate: CryptoKey;
  ephemeralPublic: Uint8Array;
  handshake: Uint8Array;
  cipher: SessionCipher | null;
  badEvents: { since: number; count: number };
  lastHeard: number;
};

type PendingRpc = { resolve: (data: unknown) => void; reject: (error: Error) => void; timer: number };
type PendingAck = { seq: number; timer: number };
type Watcher = { draw: (jpeg: Blob) => Promise<void>; busy: boolean; next: { jpeg: Blob; seq: number } | null };
type TabSlot = { abort: AbortController; release: (() => void) | null };

/** Everything kept about one PC beside what the views see. Replaced wholesale when the PC is
 * forgotten or paired again. */
class PcState {
  session: Session | null = null;
  /** Relay messages for this PC run in order (so a handshake or first snapshot can't overtake the
   * `pc_online` that started it), apart from every other PC's. */
  inbound = { chain: Promise.resolve(), queued: 0 };
  /** Sealed frames go out one at a time, so they arrive in sequence order. */
  outbound: Promise<void> = Promise.resolve();
  rpcs = new Map<number, PendingRpc>();
  strikes: { since: number; count: number } | null = null;
  handshakeTimer = 0;
  handshakeTries = 0;
  /** Given up on until the page reloads. */
  ended = false;
  replacedAt: number | null = null;
  /** Paused on the PC: no retries until it says it's online. */
  heldUntilOnline = false;
  /** Ask the relay for a fresh start with this PC on the next subscribe. */
  restarting = false;
  batches = new Batches();
  resync: { at: number; wait: number } | null = null;
  resyncTimer = 0;
  previewTargets: PreviewTargets | undefined;
  ackBudget = new AckBudget();
  pendingAcks = new Map<string, PendingAck>();

  /** Stops its timers. */
  clearTimers() {
    window.clearTimeout(this.handshakeTimer);
    window.clearTimeout(this.resyncTimer);
    this.pendingAcks.forEach((ack) => window.clearTimeout(ack.timer));
    this.handshakeTimer = 0;
    this.resyncTimer = 0;
    this.pendingAcks.clear();
  }
}

/** One relay connection and its reconnecting. */
type RelayLink = { socket: WebSocket | null; openedAt: number | null; attempts: number; reconnectTimer: number; pingTimer: number; resubscribeTimer: number; idle: boolean };

function commandError(code: string | null | undefined, error: string | null | undefined): string {
  if (code === "rate_limited") return "This PC is getting too many requests. Wait a moment and try again.";
  if (code === "previews_off") return "This PC has live previews turned off for View-only devices.";
  return error || code || "Command failed";
}

function isUnknownEvent(raw: unknown): boolean {
  const type = typeof raw === "object" && raw !== null ? (raw as { t?: unknown }).t : undefined;
  return typeof type === "string" && !EVENT_TYPES.has(type);
}

const randomRequestId = () => crypto.getRandomValues(new Uint32Array(1))[0];

/** Keeps every paired PC connected, sharing one WebSocket per relay among them. */
export class RemoteManager {
  private pcs: PairedPc[] = [];
  private runtimes = new Map<string, PcRuntime>();
  private states = new Map<string, PcState>();
  private relays = new Map<string, RelayLink>();
  /** Slots held for each PC among this browser's tabs (they outlive a re-pairing). */
  private slots = new Map<string, TabSlot>();
  private pictures = new Map<string, { jpeg: Blob; seq: number }>();
  private watchers = new Map<string, Watcher>();
  private watchersOfState = new Set<() => void>();
  private closed = false;
  private upgradeRequired = false;
  private relayIssue: RelayIssue | null = null;
  private redrawFrame = 0;
  private hiddenTimer = 0;
  private sessionPinger: number;

  constructor() {
    this.sessionPinger = window.setInterval(() => this.pingSessions(), PING_EVERY_MS);
    document.addEventListener("visibilitychange", this.onShownOrHidden);
  }

  subscribe(listener: () => void): () => void {
    this.watchersOfState.add(listener);
    return () => this.watchersOfState.delete(listener);
  }

  /** Tells the listeners, at most once a frame. */
  private emit() {
    if (this.redrawFrame || this.closed) return;
    this.redrawFrame = window.requestAnimationFrame(() => {
      this.redrawFrame = 0;
      this.watchersOfState.forEach((listener) => listener());
    });
  }

  getRuntimes(): Record<string, PcRuntime> {
    return Object.fromEntries(this.runtimes);
  }

  isUpgradeRequired(): boolean {
    return this.upgradeRequired;
  }

  getRelayIssue(): RelayIssue | null {
    return this.relayIssue;
  }

  private state(pcId: string): PcState {
    let state = this.states.get(pcId);
    if (!state) {
      state = new PcState();
      this.states.set(pcId, state);
    }
    return state;
  }

  private link(relay: string): RelayLink {
    let link = this.relays.get(relay);
    if (!link) {
      link = { socket: null, openedAt: null, attempts: 0, reconnectTimer: 0, pingTimer: 0, resubscribeTimer: 0, idle: false };
      this.relays.set(relay, link);
    }
    return link;
  }

  private openSocket(relay: string): WebSocket | null {
    const socket = this.relays.get(relay)?.socket ?? null;
    return socket?.readyState === WebSocket.OPEN ? socket : null;
  }

  private send(socket: WebSocket, message: Record<string, unknown>) {
    socket.send(JSON.stringify(message));
  }

  /** The PCs to keep connected. PCs that were forgotten or paired again start over. */
  setPcs(pcs: PairedPc[]) {
    this.pcs = pcs;
    const wanted = new Map(pcs.map((pc) => [pc.pcId, pc]));
    for (const [pcId, runtime] of [...this.runtimes]) {
      const now = wanted.get(pcId);
      if (now?.deviceId === runtime.pc.deviceId) continue;
      const socket = this.openSocket(runtime.pc.relayUrl);
      if (now && socket) this.send(socket, { t: "unsubscribe", pcId });
      if (!now) this.leaveTabSlot(pcId);
      this.forgetPictures(pcId);
      this.failCommands(pcId);
      this.states.get(pcId)?.clearTimers();
      this.states.delete(pcId);
      this.runtimes.delete(pcId);
    }
    for (const pc of pcs) {
      const runtime = this.runtimes.get(pc.pcId);
      if (runtime) {
        runtime.pc = pc;
        continue;
      }
      if (!this.slots.has(pc.pcId)) this.takeTabSlot(pc.pcId);
      const waitingForTab = this.slots.get(pc.pcId)?.release === null;
      this.runtimes.set(pc.pcId, { pc, status: waitingForTab ? "tooManyTabs" : "connecting", snapshot: null, previews: {}, lastNotice: null, problem: null, previewsOff: false });
    }
    const neededRelays = new Set(pcs.map((pc) => pc.relayUrl));
    for (const [relay, link] of this.relays) {
      if (!link.socket) continue;
      if (!neededRelays.has(relay)) {
        link.socket.close();
        link.socket = null;
        this.stopRelayTimers(relay);
      } else if (link.socket.readyState === WebSocket.OPEN) {
        this.sendSubscriptions(relay, link.socket);
      }
    }
    for (const relay of neededRelays) {
      const link = this.relays.get(relay);
      if (!link?.socket && !link?.reconnectTimer) this.dial(relay);
    }
    this.emit();
  }

  destroy() {
    this.closed = true;
    window.cancelAnimationFrame(this.redrawFrame);
    window.clearInterval(this.sessionPinger);
    window.clearTimeout(this.hiddenTimer);
    document.removeEventListener("visibilitychange", this.onShownOrHidden);
    for (const [relay, link] of this.relays) {
      link.socket?.close();
      link.socket = null;
      this.stopRelayTimers(relay);
    }
    for (const pcId of [...this.slots.keys()]) this.leaveTabSlot(pcId);
    for (const state of this.states.values()) {
      state.clearTimers();
      for (const pending of state.rpcs.values()) {
        window.clearTimeout(pending.timer);
        pending.reject(new Error("Disconnected"));
      }
      state.rpcs.clear();
    }
    this.pictures.clear();
    this.watchers.clear();
  }

  /** A tab hidden for a while lets go of its sockets and tab slots; shown again, it takes them back. */
  private onShownOrHidden = () => {
    if (this.closed) return;
    window.clearTimeout(this.hiddenTimer);
    if (document.hidden) {
      this.hiddenTimer = window.setTimeout(() => {
        if (!document.hidden) return;
        for (const link of this.relays.values()) link.socket?.close();
        for (const pcId of [...this.slots.keys()]) this.leaveTabSlot(pcId);
      }, HIDDEN_GRACE_MS);
      return;
    }
    for (const pc of this.pcs) {
      if (!this.slots.has(pc.pcId) && !this.states.get(pc.pcId)?.ended) this.takeTabSlot(pc.pcId);
    }
    for (const relay of new Set(this.pcs.map((pc) => pc.relayUrl))) {
      const link = this.link(relay);
      if (link.socket?.readyState === WebSocket.OPEN) {
        this.sendSubscriptions(relay, link.socket);
      } else if (!link.socket) {
        window.clearTimeout(link.reconnectTimer);
        link.reconnectTimer = 0;
        this.dial(relay);
      }
    }
  };

  /** Pings live sessions, and treats one that has gone silent as lost. */
  private pingSessions() {
    const now = Date.now();
    for (const [pcId, state] of this.states) {
      if (!state.session?.cipher) continue;
      if (now - state.session.lastHeard > SILENT_LIMIT_MS) this.lostSession(pcId);
      else this.sendSealed(pcId, { reqId: 0, op: "ping" }).catch(() => {});
    }
  }

  private lostSession(pcId: string) {
    const state = this.state(pcId);
    state.session = null;
    state.restarting = true;
    this.failCommands(pcId);
    const runtime = this.runtimes.get(pcId);
    if (!runtime) return;
    runtime.status = "connecting";
    this.emit();
    this.subscribeSoon(runtime.pc.relayUrl);
    this.retryLater(pcId);
  }

  private stopRelayTimers(relay: string) {
    const link = this.relays.get(relay);
    if (!link) return;
    window.clearTimeout(link.reconnectTimer);
    window.clearInterval(link.pingTimer);
    window.clearTimeout(link.resubscribeTimer);
    link.reconnectTimer = link.pingTimer = link.resubscribeTimer = 0;
  }

  private dial(relay: string, delayMs = 0) {
    if (this.closed || this.upgradeRequired) return;
    const link = this.link(relay);
    if (delayMs > 0) {
      link.reconnectTimer = window.setTimeout(() => {
        link.reconnectTimer = 0;
        if (!link.socket && this.pcs.some((pc) => pc.relayUrl === relay)) this.dial(relay);
      }, delayMs);
      return;
    }
    if (document.hidden) return;
    const socket = new WebSocket(relay);
    socket.binaryType = "arraybuffer";
    link.socket = socket;
    socket.onopen = () => {
      link.openedAt = Date.now();
      this.sendSubscriptions(relay, socket);
      link.pingTimer = window.setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) this.send(socket, { t: "ping" });
      }, RELAY_PING_MS);
    };
    socket.onmessage = (event) => {
      const data: unknown = event.data;
      if (typeof data === "string") this.onText(socket, data);
      else if (data instanceof ArrayBuffer) this.onBinary(new Uint8Array(data));
    };
    socket.onclose = () => this.onRelayClosed(relay, socket);
  }

  private onRelayClosed(relay: string, socket: WebSocket) {
    const link = this.link(relay);
    if (link.socket !== socket) return;
    this.stopRelayTimers(relay);
    const upMs = link.openedAt === null ? 0 : Date.now() - link.openedAt;
    const wasIdle = link.idle;
    link.idle = false;
    link.socket = null;
    link.openedAt = null;
    for (const pc of this.pcs.filter((pc) => pc.relayUrl === relay)) {
      const state = this.state(pc.pcId);
      state.session = null;
      state.inbound = { chain: Promise.resolve(), queued: 0 };
      state.heldUntilOnline = false;
      state.handshakeTries = 0;
      this.stopRetry(pc.pcId);
      this.failCommands(pc.pcId);
      const runtime = this.runtimes.get(pc.pcId);
      const keepsStatus = runtime && ["tooManyTabs", "paused", "deviceBusy"].includes(runtime.status);
      if (runtime && !keepsStatus) runtime.status = "offline";
    }
    this.emit();
    if (this.closed || !this.pcs.some((pc) => pc.relayUrl === relay)) return;
    // A relay that closed us for having nothing to do doesn't reset the backoff.
    const attempt = wasIdle ? link.attempts : backoffAfterClose(link.attempts, upMs);
    link.attempts = attempt + 1;
    this.dial(relay, reconnectDelay(attempt));
  }

  /** Tells the relay which PCs this tab follows on it (those it holds a tab slot for). */
  private sendSubscriptions(relay: string, socket: WebSocket) {
    const following = this.pcs.filter((pc) => pc.relayUrl === relay && !this.states.get(pc.pcId)?.ended && this.slots.get(pc.pcId)?.release);
    const entries = following.map((pc) => {
      const state = this.state(pc.pcId);
      const restart = state.restarting;
      state.restarting = false;
      return { pcId: pc.pcId, deviceId: pc.deviceId, roomToken: pc.roomToken, ...(restart ? { restart: true } : {}) };
    });
    this.send(socket, { t: "subscribe", proto: PROTO, pcs: entries });
    for (const pc of following) {
      if (!this.state(pc.pcId).handshakeTimer && this.runtimes.get(pc.pcId)?.status !== "online") this.retryLater(pc.pcId);
    }
  }

  /** Tries for one of `TAB_SLOTS` Web Locks for the PC. Without one the tab doesn't follow the PC
   * (rather than pushing out another tab) and waits for any of them to come free. */
  private takeTabSlot(pcId: string) {
    const slot: TabSlot = { abort: new AbortController(), release: null };
    this.slots.set(pcId, slot);
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks) {
      slot.release = () => {};
      return;
    }
    const names = Array.from({ length: TAB_SLOTS }, (_, i) => `voidmanager-remote/${pcId}/${i}`);
    let unavailable = 0;
    const take = (lock: Lock | null) => {
      if (slot.abort.signal.aborted) return;
      if (lock) {
        slot.abort.abort();
        return new Promise<void>((release) => this.gotTabSlot(pcId, slot, release));
      }
      unavailable += 1;
      if (unavailable < TAB_SLOTS) return;
      const runtime = this.runtimes.get(pcId);
      if (runtime) {
        runtime.status = "tooManyTabs";
        this.emit();
      }
      for (const name of names) locks.request(name, { signal: slot.abort.signal }, take).catch(() => {});
    };
    for (const name of names) locks.request(name, { ifAvailable: true }, take).catch(() => {});
  }

  private gotTabSlot(pcId: string, slot: TabSlot, release: () => void) {
    if (this.closed || this.slots.get(pcId) !== slot) return release();
    slot.release = release;
    const runtime = this.runtimes.get(pcId);
    if (!runtime) return;
    if (runtime.status === "tooManyTabs") {
      runtime.status = "connecting";
      this.emit();
    }
    if (this.openSocket(runtime.pc.relayUrl)) this.subscribeSoon(runtime.pc.relayUrl);
  }

  private leaveTabSlot(pcId: string) {
    const slot = this.slots.get(pcId);
    this.slots.delete(pcId);
    slot?.abort.abort();
    slot?.release?.();
  }

  /** Queues work for one PC; `droppable` work is skipped once too much is waiting. */
  private queueFor(pcId: string, job: () => Promise<void> | void, droppable: boolean) {
    const queue = this.state(pcId).inbound;
    if (droppable && queue.queued >= QUEUE_LIMIT) return;
    queue.queued += 1;
    queue.chain = queue.chain
      .then(job)
      .catch((error) => console.error("remote: bad relay frame", error))
      .finally(() => {
        queue.queued -= 1;
      });
  }

  private onText(socket: WebSocket, raw: string) {
    let message: { t?: string; pcId?: string; code?: string };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.t === "err") {
      if (message.code === "no_purpose") {
        for (const link of this.relays.values()) if (link.socket === socket) link.idle = true;
        return;
      }
      this.onRelayError(message.code);
      return;
    }
    const pcId = message.pcId;
    if (typeof pcId !== "string" || !this.runtimes.has(pcId)) return;
    this.queueFor(pcId, () => this.onPcStatus(socket, pcId, message.t, message.code), false);
  }

  private onRelayError(code: string | undefined) {
    if (code === "upgrade_required") this.upgradeRequired = true;
    else if (code === "frame_too_large" || code === "rate_limited" || code === "bad_version") this.relayIssue = { code, at: Date.now() };
    else return;
    this.emit();
  }

  /** What the relay says about a PC: online, offline, or why it won't connect us. */
  private async onPcStatus(socket: WebSocket, pcId: string, type: string | undefined, code: string | undefined) {
    const runtime = this.runtimes.get(pcId);
    const state = this.state(pcId);
    if (!runtime || state.ended) return;
    const dropSession = () => {
      state.session = null;
      this.failCommands(pcId);
    };

    if (type === "pc_online") {
      state.heldUntilOnline = false;
      if (state.session) return;
      if (runtime.status !== "deviceBusy") runtime.status = "connecting";
      runtime.problem = null;
      runtime.previewsOff = false;
      this.emit();
      const session = await this.newSession(runtime.pc);
      if (this.relays.get(runtime.pc.relayUrl)?.socket !== socket || state.session || state.ended) return;
      state.session = session;
      this.sendFrame(socket, pcId, session.handshake);
      this.retryLater(pcId);
      return;
    }
    if (type === "pc_offline") {
      dropSession();
      if (runtime.status !== "paused") runtime.status = "offline";
      this.emit();
      this.retryLater(pcId);
      return;
    }
    if (type !== "pc_err") return;
    switch (code) {
      case "full":
        dropSession();
        this.stopRetry(pcId);
        runtime.status = "offline";
        runtime.problem = PROBLEM.pcFull;
        break;
      case "too_many":
        dropSession();
        this.stopRetry(pcId);
        runtime.status = "tooMany";
        break;
      case "paused":
      case "device_sessions":
        dropSession();
        runtime.status = code === "paused" ? "paused" : "deviceBusy";
        runtime.problem = null;
        if (code === "paused") state.heldUntilOnline = true;
        this.retryLater(pcId);
        break;
      case "replaced": {
        if (this.relays.get(runtime.pc.relayUrl)?.socket !== socket) return;
        const now = Date.now();
        const previous = state.replacedAt;
        state.replacedAt = now;
        if (previous !== null && now - previous < REPLACED_WINDOW_MS) return this.giveUp(pcId, PROBLEM.replaced);
        dropSession();
        runtime.status = "connecting";
        this.retryLater(pcId);
        break;
      }
      default:
        return;
    }
    this.emit();
  }

  private async newSession(pc: PairedPc): Promise<Session> {
    const ephemeral = await generateEphemeralEcdh();
    const handshake = await buildHandshake(pc.keyPair.privateKey, ephemeral.publicKeyRaw, DIR_VIEWER_TO_PC, pc.pcId, pc.deviceId);
    return { pc, ephemeralPrivate: ephemeral.keyPair.privateKey, ephemeralPublic: ephemeral.publicKeyRaw, handshake, cipher: null, badEvents: { since: 0, count: 0 }, lastHeard: Date.now() };
  }

  /** If no session comes in time, tries again: resending the handshake for a live session, or a
   * fresh subscribe otherwise. The wait doubles, up to eight times the first. */
  private retryLater(pcId: string) {
    this.stopRetry(pcId);
    const state = this.state(pcId);
    if (state.heldUntilOnline) return;
    const tries = state.handshakeTries;
    state.handshakeTimer = window.setTimeout(() => {
      state.handshakeTimer = 0;
      const runtime = this.runtimes.get(pcId);
      if (!runtime || runtime.status === "online" || runtime.status === "tooMany" || state.ended || document.hidden) return;
      const socket = this.openSocket(runtime.pc.relayUrl);
      if (!socket) return;
      state.handshakeTries = tries + 1;
      if (state.session?.cipher) {
        this.sendFrame(socket, pcId, state.session.handshake);
        this.sendSealed(pcId, { reqId: 0, op: "requestSnapshot" }).catch(() => {});
      } else {
        state.session = null;
        state.restarting = true;
        this.subscribeSoon(runtime.pc.relayUrl);
      }
      this.retryLater(pcId);
    }, FIRST_RETRY_MS * 2 ** Math.min(tries, 3));
  }

  /** Subscribes again shortly, gathering several reasons into one message. */
  private subscribeSoon(relay: string) {
    const link = this.link(relay);
    if (link.resubscribeTimer) return;
    link.resubscribeTimer = window.setTimeout(() => {
      link.resubscribeTimer = 0;
      const socket = this.openSocket(relay);
      if (socket && !document.hidden) this.sendSubscriptions(relay, socket);
    }, SUBSCRIBE_GATHER_MS);
  }

  private stopRetry(pcId: string) {
    const state = this.states.get(pcId);
    if (!state) return;
    window.clearTimeout(state.handshakeTimer);
    state.handshakeTimer = 0;
  }

  /** Counts a frame the PC shouldn't have sent; too many in a short while end its session. */
  private countStrike(pcId: string) {
    const state = this.state(pcId);
    const now = Date.now();
    if (!state.strikes || now - state.strikes.since >= STRIKE_PERIOD_MS) state.strikes = { since: now, count: 0 };
    state.strikes.count += 1;
    if (state.strikes.count <= STRIKE_LIMIT) return;
    state.strikes = null;
    this.giveUp(pcId, PROBLEM.misbehaving);
  }

  /** Gives up on a PC until the page is reloaded, showing why. */
  private giveUp(pcId: string, problem: string) {
    const runtime = this.runtimes.get(pcId);
    const state = this.state(pcId);
    state.ended = true;
    state.session = null;
    this.stopRetry(pcId);
    this.failCommands(pcId);
    const socket = runtime && this.openSocket(runtime.pc.relayUrl);
    if (socket) this.send(socket, { t: "unsubscribe", pcId });
    this.leaveTabSlot(pcId);
    if (runtime) {
      runtime.status = "offline";
      runtime.problem = problem;
    }
    this.emit();
  }

  private failCommands(pcId: string) {
    const state = this.states.get(pcId);
    if (!state) return;
    for (const pending of state.rpcs.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(new Error("PC disconnected"));
    }
    state.rpcs.clear();
  }

  /** A routed frame to the PC: `[ROUTED_VERSION][PC id][payload]`. */
  private sendFrame(socket: WebSocket, pcId: string, payload: Uint8Array) {
    if (socket.readyState === WebSocket.OPEN) socket.send(concat(Uint8Array.of(ROUTED_VERSION), uuidToBytes(pcId), payload));
  }

  private onBinary(bytes: Uint8Array) {
    if (bytes.length < ROUTED_HEADER + 1 || bytes[0] !== ROUTED_VERSION) return;
    const pcId = bytesToUuid(bytes.slice(1, ROUTED_HEADER));
    if (!this.runtimes.has(pcId)) return;
    const payload = bytes.slice(ROUTED_HEADER);
    this.queueFor(pcId, () => this.onPcBinary(pcId, payload), true);
  }

  /** A frame from the PC: its handshake, or sealed data. */
  private async onPcBinary(pcId: string, payload: Uint8Array) {
    const session = this.states.get(pcId)?.session;
    const runtime = this.runtimes.get(pcId);
    if (!session || !runtime) return;
    const kind = payload[0];
    if (kind === FRAME_HANDSHAKE) return session.cipher ? this.rekey(pcId, session, payload) : this.completeHandshake(pcId, session, payload);
    if (kind !== FRAME_DATA || !session.cipher) return this.countStrike(pcId);
    let plaintext: Uint8Array;
    try {
      plaintext = await session.cipher.open(payload);
    } catch {
      return this.countStrike(pcId);
    }
    session.lastHeard = Date.now();
    if (plaintext.length < 2) return this.countStrike(pcId);
    if (plaintext[0] === MESSAGE_JSON) return this.onJson(runtime, session, plaintext.slice(1));
    if (plaintext[0] === MESSAGE_PICTURE) return this.onPicture(runtime, plaintext);
    this.countStrike(pcId);
  }

  private async completeHandshake(pcId: string, session: Session, payload: Uint8Array) {
    try {
      const pcEphemeral = await verifyHandshake(fromB64Url(session.pc.pcPubB64), payload, DIR_PC_TO_VIEWER, pcId, session.pc.deviceId);
      session.cipher = await SessionCipher.derive(session.ephemeralPrivate, pcEphemeral, pcEphemeral, session.ephemeralPublic, false);
      session.lastHeard = Date.now();
    } catch (error) {
      console.error("E2EE handshake verification failed for PC", pcId, error);
      this.giveUp(pcId, PROBLEM.badHandshake);
      return;
    }
    this.sendSealed(pcId, { reqId: 0, op: "ping" }).catch(() => {});
  }

  /** The PC started a new session on its side: answer with a fresh one of ours. Counted as a strike,
   * so a PC can't keep forcing new handshakes. */
  private async rekey(pcId: string, session: Session, payload: Uint8Array) {
    let pcEphemeral: Uint8Array;
    try {
      pcEphemeral = await verifyHandshake(fromB64Url(session.pc.pcPubB64), payload, DIR_PC_TO_VIEWER, pcId, session.pc.deviceId);
    } catch {
      return this.countStrike(pcId);
    }
    this.countStrike(pcId);
    const state = this.state(pcId);
    const runtime = this.runtimes.get(pcId);
    const socket = this.relays.get(session.pc.relayUrl)?.socket;
    if (!runtime || !socket || state.session !== session) return;
    const fresh = await this.newSession(session.pc);
    fresh.cipher = await SessionCipher.derive(fresh.ephemeralPrivate, pcEphemeral, pcEphemeral, fresh.ephemeralPublic, false);
    if (state.session !== session) return;
    state.session = fresh;
    this.failCommands(pcId);
    runtime.status = "connecting";
    this.emit();
    this.sendFrame(socket, pcId, fresh.handshake);
    this.sendSealed(pcId, { reqId: 0, op: "ping" }).catch(() => {});
    this.retryLater(pcId);
  }

  private onJson(runtime: PcRuntime, session: Session, body: Uint8Array) {
    let raw: unknown = null;
    try {
      raw = JSON.parse(fromUtf8.decode(body));
    } catch {
      raw = null;
    }
    const event = parseEvent(raw);
    if (event) return this.handleEvent(runtime, event);
    const pcId = runtime.pc.pcId;
    if (isUnknownEvent(raw)) {
      console.debug("remote: ignored an event type this dashboard doesn't know", pcId);
      return;
    }
    console.warn("remote: dropped a malformed event from PC", pcId);
    const now = Date.now();
    if (now - session.badEvents.since >= BAD_EVENT_PERIOD_MS) session.badEvents = { since: now, count: 0 };
    session.badEvents.count += 1;
    if (session.badEvents.count >= BAD_EVENT_LIMIT) return this.giveUp(pcId, PROBLEM.badData);
    runtime.problem = PROBLEM.badData;
    this.countStrike(pcId);
    this.emit();
  }

  private handleEvent(runtime: PcRuntime, event: RemoteEvent) {
    const pcId = runtime.pc.pcId;
    const state = this.state(pcId);
    const snapshot = runtime.snapshot;
    switch (event.t) {
      case "snapshot":
        runtime.snapshot = { ...event.data, pcName: shownName(event.data.pcName) };
        state.batches.started(event.batch, ALL_LISTS);
        runtime.status = "online";
        runtime.problem = null;
        runtime.lastNotice = null;
        window.clearTimeout(state.resyncTimer);
        state.resyncTimer = 0;
        this.stopRetry(pcId);
        state.handshakeTries = 0;
        break;
      case "accountsUpdated":
        if (!snapshot) break;
        runtime.snapshot = { ...snapshot, accounts: event.accounts, groups: event.groups };
        state.batches.started(event.batch, ["accounts", "groups"]);
        break;
      case "accountsPage": {
        if (!snapshot) return;
        const added = state.batches.belongs("accounts", event.batch) ? appendPage(snapshot.accounts, event.offset, event.accounts) : null;
        if (!added) return this.resync(runtime);
        if (added.truncated) this.listCut(runtime);
        runtime.snapshot = { ...snapshot, accounts: added.items };
        break;
      }
      case "page": {
        if (!snapshot) return;
        const added = state.batches.belongs(event.page.list, event.batch) ? withPage(snapshot, event.offset, event.page) : null;
        if (!added) return this.resync(runtime);
        if (added.truncated) this.listCut(runtime);
        runtime.snapshot = added.snapshot;
        break;
      }
      case "instancesUpdated":
        if (!snapshot) break;
        runtime.snapshot = { ...snapshot, instances: event.instances };
        state.batches.started(event.batch, ["instances"]);
        break;
      case "metricsUpdated": {
        if (!snapshot) break;
        state.batches.started(event.batch, ["metrics"]);
        const { metrics, systemUsage, windowsLocked, vaultLocked, shutdownAt } = event;
        runtime.snapshot = { ...snapshot, metrics, systemUsage, windowsLocked, vaultLocked, shutdownAt };
        break;
      }
      case "bulkProgress":
        if (!snapshot) break;
        runtime.snapshot = { ...snapshot, bulkProgress: event.progress };
        state.batches.started(event.batch, ["bulkItems"]);
        break;
      case "notice":
        runtime.lastNotice = { error: event.error, message: event.message, at: Date.now() };
        if (event.error && !snapshot) runtime.problem = event.message;
        break;
      case "rpcResult": {
        const pending = state.rpcs.get(event.reqId);
        if (!pending) return;
        window.clearTimeout(pending.timer);
        state.rpcs.delete(event.reqId);
        if (event.ok) pending.resolve(event.data);
        else pending.reject(new RpcError(commandError(event.code, event.error), event.code ?? null));
        return;
      }
      case "webRtcSignal":
        return;
    }
    this.emit();
  }

  private listCut(runtime: PcRuntime) {
    runtime.lastNotice = { error: true, message: PROBLEM.listTooLong, at: Date.now() };
  }

  /** A page didn't follow on: say so and ask for a fresh snapshot, no more often than the backoff allows. */
  private resync(runtime: PcRuntime) {
    const pcId = runtime.pc.pcId;
    const state = this.state(pcId);
    runtime.lastNotice = { error: true, message: PROBLEM.listGap, at: Date.now() };
    this.emit();
    if (state.resyncTimer) return;
    const due = state.resync ? state.resync.at + state.resync.wait - Date.now() : 0;
    if (due <= 0) return this.askForSnapshot(pcId);
    state.resyncTimer = window.setTimeout(() => {
      state.resyncTimer = 0;
      this.askForSnapshot(pcId);
    }, due);
  }

  private askForSnapshot(pcId: string) {
    const state = this.state(pcId);
    const now = Date.now();
    const last = state.resync;
    const wait = last && now - last.at < RELOAD_MOST_MS * 2 ? Math.min(last.wait * 2, RELOAD_MOST_MS) : RELOAD_FIRST_MS;
    state.resync = { at: now, wait };
    this.sendSealed(pcId, { reqId: 0, op: "requestSnapshot" }).catch(() => {});
  }

  /** A live picture, only for a client asked for (others count against the PC, unless the ask may
   * not have reached it yet). A picture with no image only updates the client's status; a
   * minimized window keeps showing its last image. */
  private onPicture(runtime: PcRuntime, plaintext: Uint8Array) {
    const pcId = runtime.pc.pcId;
    const picture = readPicture(plaintext);
    if (!picture) return this.countStrike(pcId);
    const { instanceId, seq, ageMs, status, jpeg } = picture;
    const asked = this.state(pcId).previewTargets;
    if (!asked?.keep.has(instanceId)) {
      if (!asked?.recent.has(instanceId) || !inFlight(asked, Date.now())) this.countStrike(pcId);
      return;
    }
    const key = `${pcId}/${instanceId}`;
    const previous = runtime.previews[instanceId];
    const showsImage = jpeg.length > 0 || (status === 1 && !!previous?.picture);
    if (!showsImage) this.pictures.delete(key);
    if (!previous || previous.status !== status || previous.picture !== showsImage) {
      runtime.previews = { ...runtime.previews, [instanceId]: { instanceId, seq, ageMs, status, picture: showsImage } };
      this.emit();
    }
    if (jpeg.length === 0) return;
    const frame = { jpeg: new Blob([jpeg as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }), seq };
    this.pictures.set(key, frame);
    const watcher = this.watchers.get(key);
    if (!watcher) return this.ackPicture(pcId, instanceId, seq);
    watcher.next = frame;
    void this.drawPictures(pcId, instanceId, watcher);
  }

  /** Draws the newest waiting picture, acking each once it's drawn. */
  private async drawPictures(pcId: string, instanceId: string, watcher: Watcher) {
    if (watcher.busy) return;
    watcher.busy = true;
    while (watcher.next) {
      const { jpeg, seq } = watcher.next;
      watcher.next = null;
      await watcher.draw(jpeg).catch(() => {});
      this.ackPicture(pcId, instanceId, seq);
    }
    watcher.busy = false;
  }

  /** Acks a picture at once while the ack budget allows (the PC never sends more than that), or else
   * once a token frees up, then for the newest picture, which covers older ones. So a PC sending a
   * flood of tiny pictures can't make this tab flood the relay with acks. */
  private ackPicture(pcId: string, instanceId: string, seq: number) {
    const state = this.state(pcId);
    const waiting = state.pendingAcks.get(instanceId);
    if (waiting) {
      waiting.seq = Math.max(waiting.seq, seq);
      return;
    }
    const wait = state.ackBudget.take();
    if (wait === 0) {
      this.sendSealed(pcId, { reqId: 0, op: "previewAck", instanceId, seq }).catch(() => {});
      return;
    }
    const ack: PendingAck = {
      seq,
      timer: window.setTimeout(() => {
        state.pendingAcks.delete(instanceId);
        this.ackPicture(pcId, instanceId, ack.seq);
      }, wait),
    };
    state.pendingAcks.set(instanceId, ack);
  }

  private forgetPictures(pcId: string) {
    for (const key of [...this.pictures.keys()]) if (key.startsWith(`${pcId}/`)) this.pictures.delete(key);
  }

  /** Calls `draw` with each new picture of the client, starting with the latest one if any.
   * Returns the way to stop. */
  watchPreview(pcId: string, instanceId: string, draw: (jpeg: Blob) => Promise<void>): () => void {
    const key = `${pcId}/${instanceId}`;
    const watcher: Watcher = { draw, busy: false, next: null };
    this.watchers.set(key, watcher);
    const latest = this.pictures.get(key);
    if (latest) void draw(latest.jpeg).catch(() => {});
    return () => {
      if (this.watchers.get(key) === watcher) this.watchers.delete(key);
    };
  }

  /** Sends a sealed command to the PC and waits for that PC's answer to it. */
  async rpc<T = unknown>(pcId: string, command: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<T> {
    this.channel(pcId);
    const state = this.state(pcId);
    let reqId = randomRequestId();
    while (reqId === 0 || state.rpcs.has(reqId)) reqId = randomRequestId();
    const answer = new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        state.rpcs.delete(reqId);
        reject(new Error("Command timed out"));
      }, timeoutMs);
      state.rpcs.set(reqId, { resolve: resolve as (data: unknown) => void, reject, timer });
    });
    try {
      await this.sendSealed(pcId, { reqId, ...command });
    } catch (error) {
      const pending = state.rpcs.get(reqId);
      if (pending) window.clearTimeout(pending.timer);
      state.rpcs.delete(reqId);
      throw error;
    }
    return answer;
  }

  /** The open socket and cipher for a PC, or why there isn't one. */
  private channel(pcId: string): { socket: WebSocket; cipher: SessionCipher } {
    const session = this.states.get(pcId)?.session;
    if (!session?.cipher) throw new Error("PC is not connected");
    const socket = this.openSocket(session.pc.relayUrl);
    if (!socket) throw new Error("Relay offline");
    return { socket, cipher: session.cipher };
  }

  /** Seals and sends a JSON message, after any still going out to the same PC. */
  private async sendSealed(pcId: string, body: Record<string, unknown>): Promise<void> {
    const { socket, cipher } = this.channel(pcId);
    const state = this.state(pcId);
    const payload = concat(Uint8Array.of(MESSAGE_JSON), utf8.encode(JSON.stringify(body)));
    const sent = state.outbound.then(async () => this.sendFrame(socket, pcId, await cipher.seal(payload)));
    state.outbound = sent.catch(() => {});
    await sent;
  }

  /** Which clients' live pictures to receive from a PC (asked again until the PC confirms).
   * Pictures of any other client are dropped. */
  setPreviewTargets(pcId: string, targets: RemotePreviewTarget[]) {
    const state = this.state(pcId);
    const asked = nextTargets(state.previewTargets, targets, Date.now());
    state.previewTargets = asked;
    const runtime = this.runtimes.get(pcId);
    if (runtime) {
      const kept: Record<string, PreviewFrame> = {};
      for (const [id, preview] of Object.entries(runtime.previews)) {
        if (asked.keep.has(id)) kept[id] = preview;
        else this.pictures.delete(`${pcId}/${id}`);
      }
      runtime.previews = kept;
    }
    this.askForPreviews(pcId, targets, asked, 0);
  }

  private askForPreviews(pcId: string, targets: RemotePreviewTarget[], asked: PreviewTargets, attempt: number) {
    const state = this.state(pcId);
    const stillCurrent = () => state.previewTargets === asked;
    const settled = () => {
      asked.confirmed = true;
      asked.changedAt = Date.now();
    };
    this.rpc(pcId, { op: "subscribePreviews", targets }, PREVIEW_RPC_MS).then(
      () => stillCurrent() && settled(),
      (error: unknown) => {
        if (!stillCurrent()) return;
        if (error instanceof RpcError && error.code === "previews_off") {
          settled();
          const runtime = this.runtimes.get(pcId);
          if (runtime && !runtime.previewsOff) {
            runtime.previewsOff = true;
            this.emit();
          }
          return;
        }
        if (attempt + 1 >= PREVIEW_RETRIES || !state.session?.cipher) return settled();
        window.setTimeout(() => stillCurrent() && this.askForPreviews(pcId, targets, asked, attempt + 1), 1_000 * 2 ** attempt);
      },
    );
  }
}
