/**
 * Pairing this browser with a PC over the relay, by QR code or by typed code. Nothing is saved, and
 * the PC enrols nothing, until the person confirms here and the PC answers that it enrolled us.
 */
import {
  deriveManualPairKeys,
  deriveQrPairKey,
  DIR_PC_TO_VIEWER,
  DIR_VIEWER_TO_PC,
  fromB64Url,
  generateEphemeralEcdh,
  openPairBlob,
  pairCommit,
  PAIR_MODE_MANUAL,
  PAIR_MODE_QR,
  pairTranscript,
  sealPairBlob,
  signDeviceBinding,
  toB64Url,
  verifyPcBinding,
} from "./crypto";
import { devicesReplacedBy, loadPairedPcs, newDeviceIdentity, whyNotStored, type DeviceIdentity, type PairedPc } from "./storage";
import { cleanName, MAX_PC_NAME } from "./validate";
import { PROTO, RELAY_PING_MS } from "./wire";

/** How long a pairing may take in all, and how long the person gets to confirm once the PC answered. */
const PAIR_TIMEOUT_MS = 120_000;
const PAIR_CONFIRM_MS = 60_000;
const NO_BYTES = new Uint8Array();

const PATTERN = {
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  pairId: /^[0-9a-f]{16,64}$/,
  /** 32 bytes as base64url: room tokens and QR secrets. */
  secret32: /^[A-Za-z0-9_-]{43}$/,
  base64url: /^[A-Za-z0-9_-]+$/,
};

const MESSAGE = {
  checkFailed: "Pairing check failed. Start a fresh pairing in Cobra.",
  closed: "Cobra closed this pairing before it finished. Start a fresh pairing in Cobra.",
  expired: "Pairing code expired. Start a fresh pairing in Cobra.",
  busy: "Another device is already using this pairing code. Start a fresh pairing in Cobra.",
  timedOut: "Pairing timed out. Start a fresh pairing in Cobra.",
  denied: "Pairing was denied on the PC.",
  aborted: "Cobra stopped this pairing: another device used the code, or the request was changed on the way. Start a fresh pairing in Cobra.",
  outdated: "This dashboard is out of date. Reload the page to update it.",
  lostRelay: "Lost the connection to the relay. Try again.",
  badQr: "This QR link is not valid. Open a fresh QR code in Cobra.",
};

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const parseJson = <T>(data: Uint8Array) => JSON.parse(new TextDecoder().decode(data)) as T;

/** A pairing message from the PC, as it arrives (nothing in it trusted yet). */
type PairOuter = { mode?: unknown; pairId?: unknown; pcEphemPubB64?: unknown; blob?: unknown };
/** Sends a message to the PC through the pairing room. */
type PairJoin = (pairId: string, msg: Record<string, unknown>) => void;
/** An ack that checked out, and how to make the message that accepts it. */
type PairAccepted = { pc: PairedPc; pairId: string; pairKey: CryptoKey; done: () => Promise<Record<string, unknown>> };

/** One way of pairing: its first message, then what it makes of each message from the PC. */
export type PairFlow = {
  first: { pairId: string; msg: Record<string, unknown> };
  step: (outer: PairOuter, join: PairJoin) => Promise<PairAccepted | null>;
};

/** A PC whose ack checked out. `confirm`, called once the person has said yes (and, for a typed code,
 * that both screens show the same digits), enrols this browser and saves the pairing. */
export type PairOffer = { pc: PairedPc; sas: string | null; confirm: () => Promise<PairedPc> };
export type PairTask = { promise: Promise<PairOffer>; cancel: () => void };

/** The wording that depends on how the pairing was started. */
type PairTexts = { notFound: string; rateLimited: string };

function errorFor(code: string | undefined, texts: PairTexts): string {
  switch (code) {
    case "rate_limited":
      return texts.rateLimited;
    case "expired":
      return MESSAGE.expired;
    case "closed":
      return MESSAGE.closed;
    case "busy":
      return MESSAGE.busy;
    default:
      return texts.notFound;
  }
}

/** Opens the PC's sealed ack and checks it, including the PC's signature over this pairing's
 * transcript, before anything is kept. */
export async function readPairAck(pairKey: CryptoKey, pairId: string, blob: string, transcript: Uint8Array, device: DeviceIdentity, relayUrl: string): Promise<PairedPc> {
  const ack = parseJson<Record<string, unknown>>(await openPairBlob(pairKey, DIR_PC_TO_VIEWER, pairId, blob));
  const field = (name: string) => (typeof ack[name] === "string" ? (ack[name] as string) : "");
  const pcId = field("pcId");
  const pcName = cleanName(field("pcName"));
  const pcPubB64 = field("pcPubB64");
  const roomToken = field("roomToken");
  const sigB64 = field("sigB64");
  const wellFormed = PATTERN.uuid.test(pcId) && pcName !== "" && [...pcName].length <= MAX_PC_NAME && PATTERN.secret32.test(roomToken) && PATTERN.base64url.test(pcPubB64) && PATTERN.base64url.test(sigB64);
  if (!wellFormed) throw new Error("Malformed pairing ack");
  const signed = await verifyPcBinding(fromB64Url(pcPubB64), transcript, pcId, device.deviceId, fromB64Url(sigB64));
  if (!signed) throw new Error("PC signature invalid");
  const role = ack.role === "control" ? "control" : "readonly";
  return { pcId, pcName, pcPubB64, roomToken, relayUrl, role, addedAt: Date.now(), deviceId: device.deviceId, keyPair: device.keyPair };
}

/** Whether `blob` is the PC's `{ mode: "enrolled" }` sealed with this pairing's key (`enrolled_msg` in
 * the PC's pairing.rs). Only that saves the pairing, so the relay can't trick this browser into
 * replacing a pairing that works. */
export async function isEnrolledBlob(pairKey: CryptoKey, pairId: string, blob: unknown): Promise<boolean> {
  if (typeof blob !== "string") return false;
  try {
    const inner = parseJson<{ mode?: unknown } | null>(await openPairBlob(pairKey, DIR_PC_TO_VIEWER, pairId, blob));
    return inner?.mode === "enrolled";
  } catch {
    return false;
  }
}

/** Our device's key, proven over this pairing, sealed for the PC. */
async function sealedDevice(pairKey: CryptoKey, pairId: string, transcript: Uint8Array, device: DeviceIdentity, label: string): Promise<string> {
  const signature = await signDeviceBinding(device.keyPair.privateKey, transcript, device.deviceId, device.publicKeyRaw);
  const body = { deviceId: device.deviceId, devicePubB64: toB64Url(device.publicKeyRaw), label, sigB64: toB64Url(signature) };
  return sealPairBlob(pairKey, DIR_VIEWER_TO_PC, pairId, json(body));
}

/** The `done` message that accepts `pc`. When this browser already has the PC, it also proves each
 * older device over this transcript, so the PC drops them rather than keeping dead entries. */
async function doneMessage(pairKey: CryptoKey, pairId: string, transcript: Uint8Array, pc: PairedPc): Promise<Record<string, unknown>> {
  const stored = await loadPairedPcs();
  const refusal = whyNotStored(stored, pc);
  if (refusal) throw new Error(refusal);
  const proof: Record<string, unknown> = { mode: "done" };
  try {
    proof.replaces = await Promise.all(
      devicesReplacedBy(stored, pc).map(async (old) => {
        const oldPublic = new Uint8Array(await crypto.subtle.exportKey("raw", old.keyPair.publicKey));
        const signature = await signDeviceBinding(old.keyPair.privateKey, transcript, old.deviceId, oldPublic);
        return { deviceId: old.deviceId, sigB64: toB64Url(signature) };
      }),
    );
  } catch (error) {
    console.warn("remote: the older pairings couldn't be proven, so the PC keeps listing them", error);
  }
  return { mode: "done", blob: await sealPairBlob(pairKey, DIR_VIEWER_TO_PC, pairId, json(proof)) };
}

/** Messages from the PC that end the pairing outright. */
const ENDINGS: Record<string, string> = { denied: MESSAGE.denied, closed: MESSAGE.closed, expired: MESSAGE.expired, aborted: MESSAGE.aborted };

/** Runs a pairing flow over its own relay socket until the PC's ack is offered, then waits for the
 * person's confirmation and the PC's enrolment. */
function pairOverRelay(relayUrl: string, texts: PairTexts, prepare: () => Promise<PairFlow>, codeShown: () => string | null): PairTask {
  let stop: ((error: Error) => void) | null = null;
  let cancelled = false;

  const run = (flow: PairFlow) =>
    new Promise<PairOffer>((resolve, reject) => {
      if (cancelled) {
        reject(new Error("Cancelled"));
        return;
      }
      const ws = new WebSocket(relayUrl);
      let finished = false;
      let offer: PairAccepted | null = null;
      let enrolment: { resolve: (pc: PairedPc) => void; reject: (error: Error) => void } | null = null;
      let failure: Error | null = null;
      let incoming = Promise.resolve();
      let deadline = Date.now() + PAIR_TIMEOUT_MS;
      const timedOut = () => finish(new Error(MESSAGE.timedOut));
      let timer = window.setTimeout(timedOut, PAIR_TIMEOUT_MS);
      const keepalive = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ping" }));
      }, RELAY_PING_MS);

      const send: PairJoin = (pairId, msg) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ t: "pair_join", proto: PROTO, pairId, data: toB64Url(json(msg)) }));
      };

      function finish(error: Error | null, pc?: PairedPc) {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        window.clearInterval(keepalive);
        ws.close();
        failure = error;
        if (!offer) reject(error ?? new Error(MESSAGE.checkFailed));
        else if (enrolment && pc) enrolment.resolve(pc);
        else if (enrolment) enrolment.reject(error ?? new Error(MESSAGE.checkFailed));
      }
      stop = finish;

      const confirm = () =>
        new Promise<PairedPc>((resolveConfirm, rejectConfirm) => {
          if (finished || !offer) return rejectConfirm(failure ?? new Error(MESSAGE.checkFailed));
          if (enrolment) return rejectConfirm(new Error("Already confirming"));
          enrolment = { resolve: resolveConfirm, reject: rejectConfirm };
          const accepted = offer;
          accepted.done().then(
            (msg) => send(accepted.pairId, msg),
            (error: unknown) => finish(error instanceof Error ? error : new Error(MESSAGE.checkFailed)),
          );
        });

      const onRelayMessage = async (raw: string) => {
        const relayed = JSON.parse(raw) as { t?: string; data?: unknown; code?: string };
        if (relayed.t === "pair_err") return finish(new Error(errorFor(relayed.code, texts)));
        if (relayed.t === "err" && relayed.code === "upgrade_required") return finish(new Error(MESSAGE.outdated));
        if (relayed.t !== "pair_msg" || typeof relayed.data !== "string") return;
        const outer = parseJson<PairOuter>(fromB64Url(relayed.data));
        const mode = typeof outer.mode === "string" ? outer.mode : "";
        if (Object.hasOwn(ENDINGS, mode)) return finish(new Error(ENDINGS[mode]));
        if (mode === "enrolled") {
          if (!offer || !enrolment) return;
          const genuine = await isEnrolledBlob(offer.pairKey, offer.pairId, outer.blob);
          return genuine ? finish(null, offer.pc) : finish(new Error(MESSAGE.checkFailed));
        }
        if (offer) return;
        const accepted = await flow.step(outer, send);
        if (!accepted) return;
        offer = accepted;
        // The person gets at least PAIR_CONFIRM_MS to look and confirm.
        deadline = Math.max(deadline, Date.now() + PAIR_CONFIRM_MS);
        window.clearTimeout(timer);
        timer = window.setTimeout(timedOut, deadline - Date.now());
        resolve({ pc: accepted.pc, sas: codeShown(), confirm });
      };

      ws.onopen = () => send(flow.first.pairId, flow.first.msg);
      ws.onerror = () => finish(new Error(`Could not reach relay (${relayUrl}).`));
      ws.onclose = () => finish(new Error(MESSAGE.lostRelay));
      ws.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        const raw = event.data;
        incoming = incoming.then(() => onRelayMessage(raw)).catch(() => finish(new Error(MESSAGE.checkFailed)));
      };
    });

  return {
    promise: prepare().then(run),
    cancel: () => {
      cancelled = true;
      stop?.(new Error("Cancelled"));
    },
  };
}

/** The QR flow. It only answers an ack sealed with the QR key and signed over its own transcript,
 * never a typed-code challenge, and its pairing id must be a real one (never a typed code). */
export async function qrPairFlow(relayUrl: string, pairId: string, secretB64: string, label: string): Promise<PairFlow> {
  if (!PATTERN.pairId.test(pairId) || !PATTERN.secret32.test(secretB64)) throw new Error(MESSAGE.badQr);
  const pairKey = await deriveQrPairKey(fromB64Url(secretB64), pairId);
  const device = await newDeviceIdentity();
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const transcript = await pairTranscript(PAIR_MODE_QR, pairId, NO_BYTES, NO_BYTES, nonce);
  const blob = await sealedDevice(pairKey, pairId, transcript, device, label);
  return {
    first: { pairId, msg: { mode: "qr", nonceB64: toB64Url(nonce), blob } },
    step: async (outer) => {
      if (outer.mode !== "ack" || typeof outer.blob !== "string") return null;
      const pc = await readPairAck(pairKey, pairId, outer.blob, transcript, device, relayUrl);
      return { pc, pairId, pairKey, done: () => doneMessage(pairKey, pairId, transcript, pc) };
    },
  };
}

/** Pairing from a QR code (`#pair=<pairId>.<secretB64>`). The secret never reaches the relay, and
 * the PC still has to approve. */
export function pairWithQr(relayUrl: string, pairId: string, secretB64: string, label: string): PairTask {
  const texts = { notFound: "Pairing session not found. Open a fresh QR code in Cobra.", rateLimited: "Too many attempts. Wait a minute and try again." };
  return pairOverRelay(relayUrl, texts, () => qrPairFlow(relayUrl, pairId, secretB64, label), () => null);
}

/**
 * Pairing with a typed code (`ABCD-2345`). The browser commits to its ephemeral key before the PC
 * shows its own, then both screens show a six-digit check (over the whole transcript) for the
 * person to compare; the ack only becomes an offer they confirm here.
 */
export function pairWithManualCode(relayUrl: string, manualCode: string, label: string, onSas: (sas: string) => void): PairTask {
  let code: string | null = null;
  const texts = {
    notFound: "Invalid pairing code — check Cobra Settings → Remote.",
    rateLimited: "Too many pairing attempts on the relay right now. Try again in a minute, or scan the QR code.",
  };
  const prepare = async (): Promise<PairFlow> => {
    const device = await newDeviceIdentity();
    const ephemeral = await generateEphemeralEcdh();
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    const commitment = await pairCommit(ephemeral.publicKeyRaw, nonce);
    let agreed: { pairId: string; pairKey: CryptoKey; transcript: Uint8Array } | null = null;
    return {
      first: { pairId: manualCode.trim(), msg: { mode: "manual_commit", commitB64: toB64Url(commitment) } },
      step: async (outer, send) => {
        if (outer.mode === "manual_challenge" && !agreed) {
          const pairId = typeof outer.pairId === "string" ? outer.pairId : "";
          const pcEphemeral = typeof outer.pcEphemPubB64 === "string" ? fromB64Url(outer.pcEphemPubB64) : NO_BYTES;
          if (!PATTERN.pairId.test(pairId) || pcEphemeral.length !== 65) throw new Error("Malformed challenge");
          const transcript = await pairTranscript(PAIR_MODE_MANUAL, pairId, pcEphemeral, ephemeral.publicKeyRaw, nonce);
          const { pairKey, sas } = await deriveManualPairKeys(ephemeral.keyPair.privateKey, pcEphemeral, transcript);
          const blob = await sealedDevice(pairKey, pairId, transcript, device, label);
          agreed = { pairId, pairKey, transcript };
          send(pairId, { mode: "manual_reveal", ephemPubB64: toB64Url(ephemeral.publicKeyRaw), nonceB64: toB64Url(nonce), blob });
          code = sas;
          onSas(sas);
          return null;
        }
        if (outer.mode === "ack" && agreed && typeof outer.blob === "string") {
          const { pairId, pairKey, transcript } = agreed;
          const pc = await readPairAck(pairKey, pairId, outer.blob, transcript, device, relayUrl);
          return { pc, pairId, pairKey, done: () => doneMessage(pairKey, pairId, transcript, pc) };
        }
        return null;
      },
    };
  };
  return pairOverRelay(relayUrl, texts, prepare, () => code);
}
