/**
 * The Remote protocol's cryptography on the phone, with the browser's own WebCrypto: P-256 ECDH
 * and ECDSA (SHA-256), HKDF-SHA256 and AES-256-GCM. Every byte has to match the PC's side,
 * `src-tauri/src/remote/crypto.rs`; the tests check both against the same fixed vectors.
 */

export const FRAME_HANDSHAKE = 0x01;
export const FRAME_DATA = 0x02;
export const DIR_PC_TO_VIEWER = 0x01;
export const DIR_VIEWER_TO_PC = 0x02;
export const PAIR_MODE_QR = 0x01;
export const PAIR_MODE_MANUAL = 0x02;

export type Bytes = Uint8Array<ArrayBuffer>;

const utf8 = (text: string) => new TextEncoder().encode(text);

/** Domain-separation labels, the same as the PC's. Changing one unpairs every device. */
const LABEL = {
  handshake: utf8("voidmanager-remote-v1-hs"),
  session: utf8("voidmanager-remote-v1-session"),
  qrPair: utf8("voidmanager-remote-v2-pair-qr"),
  manualPair: utf8("voidmanager-remote-v2-manual"),
  manualCode: utf8("voidmanager-remote-v2-sas"),
  transcript: utf8("voidmanager-remote-v2-pair"),
  commit: utf8("voidmanager-remote-v2-commit"),
  blob: utf8("voidmanager-remote-v2-blob"),
  device: utf8("voidmanager-remote-v2-device"),
  pc: utf8("voidmanager-remote-v2-pc"),
};

const HANDSHAKE_LEN = 1 + 65 + 64;
const SEQ_LEN = 8;
const TAG_LEN = 16;
const BLOB_NONCE_LEN = 12;
const ECDSA = { name: "ECDSA", hash: "SHA-256" } as const;
const P256 = { namedCurve: "P-256" } as const;

/** WebCrypto's typings want an ArrayBuffer-backed view; ours always are. */
const buffer = (bytes: Uint8Array) => bytes as unknown as BufferSource;

export function toB64Url(bytes: Uint8Array): string {
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromB64Url(text: string): Uint8Array {
  const standard = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = standard.padEnd(standard.length + ((4 - (standard.length % 4)) % 4), "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  if (hex.length !== 32) throw new Error("Invalid UUID");
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new Error("Invalid UUID bytes");
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

async function generatePair(algorithm: "ECDSA" | "ECDH", usages: KeyUsage[]): Promise<{ keyPair: CryptoKeyPair; publicKeyRaw: Uint8Array }> {
  const keyPair = await crypto.subtle.generateKey({ name: algorithm, ...P256 }, false, usages);
  const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  return { keyPair, publicKeyRaw };
}

/** A lasting signing key for one pairing. Its private half can't be read back out, even by this
 * page, which is what makes it safe to keep in IndexedDB. */
export function generateIdentityKeyPair(): Promise<{ keyPair: CryptoKeyPair; publicKeyRaw: Uint8Array }> {
  return generatePair("ECDSA", ["sign", "verify"]);
}

/** A throwaway ECDH key for one session or one typed-code pairing. */
export function generateEphemeralEcdh(): Promise<{ keyPair: CryptoKeyPair; publicKeyRaw: Uint8Array }> {
  return generatePair("ECDH", ["deriveBits"]);
}

const sign = async (key: CryptoKey, message: Uint8Array) => new Uint8Array(await crypto.subtle.sign(ECDSA, key, buffer(message)));

async function verifier(publicRaw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", buffer(publicRaw), { name: "ECDSA", ...P256 }, false, ["verify"]);
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buffer(data)));
}

/** HKDF-SHA256 of `ikm` with `salt`, `length` bytes for `info`. */
async function expand(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", buffer(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: buffer(salt), info: buffer(info) }, base, length * 8);
  return new Uint8Array(bits);
}

/** The ECDH shared secret between our key and the peer's public point. */
async function sharedSecret(mine: CryptoKey, peerPublicRaw: Uint8Array): Promise<Uint8Array> {
  const peer = await crypto.subtle.importKey("raw", buffer(peerPublicRaw), { name: "ECDH", ...P256 }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, mine, 256));
}

function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", buffer(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function aesSeal(key: CryptoKey, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: buffer(iv), additionalData: buffer(aad) }, key, buffer(plaintext)));
}

async function aesOpen(key: CryptoKey, iv: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buffer(iv), additionalData: buffer(aad) }, key, buffer(sealed)));
}

/** What a handshake signs: the domain, the signer's role, both ids and its ephemeral key. */
function handshakeTranscript(role: number, pcId: string, deviceId: string, ephemeralPublic: Uint8Array): Uint8Array {
  return concat(LABEL.handshake, Uint8Array.of(role), uuidToBytes(pcId), uuidToBytes(deviceId), ephemeralPublic);
}

/** A handshake frame announcing our ephemeral key, signed with our lasting key. */
export async function buildHandshake(staticSignKey: CryptoKey, ephemPub: Uint8Array, role: number, pcId: string, deviceId: string): Promise<Uint8Array> {
  const signature = await sign(staticSignKey, handshakeTranscript(role, pcId, deviceId, ephemPub));
  return concat(Uint8Array.of(FRAME_HANDSHAKE), ephemPub, signature);
}

/** Checks the peer's handshake frame against its lasting key and role; its ephemeral key. */
export async function verifyHandshake(peerStaticPubRaw: Uint8Array, frame: Uint8Array, expectedRole: number, pcId: string, deviceId: string): Promise<Uint8Array> {
  if (frame.length !== HANDSHAKE_LEN || frame[0] !== FRAME_HANDSHAKE) throw new Error("Bad handshake length");
  const ephemeralPublic = frame.slice(1, 66);
  const signature = frame.slice(66);
  const key = await verifier(peerStaticPubRaw);
  const genuine = await crypto.subtle.verify(ECDSA, key, buffer(signature), buffer(handshakeTranscript(expectedRole, pcId, deviceId, ephemeralPublic)));
  if (!genuine) throw new Error("Handshake signature invalid");
  return ephemeralPublic;
}

/** A sequence number written big-endian into `into` at `at`. */
function writeSeq(into: Uint8Array, at: number, seq: bigint): Uint8Array {
  new DataView(into.buffer, into.byteOffset, into.byteLength).setBigUint64(at, seq, false);
  return into;
}

/** One direction of a session: its key, its direction byte and its counter. */
class Lane {
  /** The next number to send, or the lowest still accepted. */
  seq = 1n;

  constructor(
    readonly key: CryptoKey,
    readonly dir: number,
  ) {}

  /** The nonce is `[dir][0, 0, 0][seq]`, the additional data `[0x01][dir][seq]`. */
  ivAndAad(seq: bigint): { iv: Uint8Array; aad: Uint8Array } {
    const iv = new Uint8Array(12);
    iv[0] = this.dir;
    const aad = Uint8Array.of(0x01, this.dir, 0, 0, 0, 0, 0, 0, 0, 0);
    return { iv: writeSeq(iv, 4, seq), aad: writeSeq(aad, 2, seq) };
  }
}

/** A session's two AES-256-GCM keys, with counters that turn away anything replayed. */
export class SessionCipher {
  private constructor(
    private readonly sending: Lane,
    private readonly receiving: Lane,
  ) {}

  /** Session keys from ephemeral ECDH, salted with both ephemeral keys. `isPc` picks which lane
   * this end sends on. */
  static async derive(myEphemPriv: CryptoKey, peerEphemPubRaw: Uint8Array, pcEphemPubRaw: Uint8Array, viewerEphemPubRaw: Uint8Array, isPc = false): Promise<SessionCipher> {
    const shared = await sharedSecret(myEphemPriv, peerEphemPubRaw);
    const keys = await expand(shared, concat(pcEphemPubRaw, viewerEphemPubRaw), LABEL.session, 64);
    const fromPc = new Lane(await aesKey(keys.slice(0, 32)), DIR_PC_TO_VIEWER);
    const fromViewer = new Lane(await aesKey(keys.slice(32)), DIR_VIEWER_TO_PC);
    return isPc ? new SessionCipher(fromPc, fromViewer) : new SessionCipher(fromViewer, fromPc);
  }

  /** `[0x02][seq, 8 bytes big-endian][ciphertext and tag]`. */
  async seal(plaintext: Uint8Array): Promise<Uint8Array> {
    const seq = this.sending.seq++;
    const { iv, aad } = this.sending.ivAndAad(seq);
    const sealed = await aesSeal(this.sending.key, iv, aad, plaintext);
    return concat(writeSeq(Uint8Array.of(FRAME_DATA, 0, 0, 0, 0, 0, 0, 0, 0), 1, seq), sealed);
  }

  /** Opens a data frame whose number is above every one opened before. */
  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (frame.length < 1 + SEQ_LEN + TAG_LEN || frame[0] !== FRAME_DATA) throw new Error("Bad data frame");
    const seq = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getBigUint64(1, false);
    if (seq < this.receiving.seq) throw new Error("Replay detected");
    const { iv, aad } = this.receiving.ivAndAad(seq);
    const plaintext = await aesOpen(this.receiving.key, iv, aad, frame.slice(1 + SEQ_LEN));
    this.receiving.seq = seq + 1n;
    return plaintext;
  }
}

/** The pairing key of a QR pairing, from the QR's secret and the pairing id. */
export async function deriveQrPairKey(pairSecret: Uint8Array, pairId: string): Promise<CryptoKey> {
  return aesKey(await expand(pairSecret, utf8(pairId), LABEL.qrPair, 32));
}

/** The pairing transcript, as the PC's `pair_transcript` makes it (QR pairings pass empty ephemerals). */
export async function pairTranscript(mode: number, pairId: string, pcEphemPub: Uint8Array, browserEphemPub: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
  const id = utf8(pairId);
  if (id.length > 255 || nonce.length !== 32) throw new Error("Bad pairing transcript input");
  return sha256(concat(LABEL.transcript, Uint8Array.of(mode, id.length), id, pcEphemPub, browserEphemPub, nonce));
}

/** A typed-code pairing's commitment to our ephemeral key, sent before we see the PC's. */
export function pairCommit(browserEphemPub: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
  return sha256(concat(LABEL.commit, browserEphemPub, nonce));
}

/** A typed-code pairing's key and the six-digit check code ("123 456") both screens show. */
export async function deriveManualPairKeys(myEphemPriv: CryptoKey, peerEphemPubRaw: Uint8Array, transcript: Uint8Array): Promise<{ pairKey: CryptoKey; sas: string }> {
  const shared = await sharedSecret(myEphemPriv, peerEphemPubRaw);
  const [keyBytes, codeBytes] = await Promise.all([expand(shared, transcript, LABEL.manualPair, 32), expand(shared, transcript, LABEL.manualCode, 4)]);
  const code = new DataView(codeBytes.buffer, codeBytes.byteOffset, 4).getUint32(0, false) % 1_000_000;
  const half = (value: number) => String(value).padStart(3, "0");
  return { pairKey: await aesKey(keyBytes), sas: `${half(Math.floor(code / 1000))} ${half(code % 1000)}` };
}

/** A pairing blob's additional data, so a blob can't be sent back the way it came. */
const blobAad = (dir: number, pairId: string) => concat(LABEL.blob, Uint8Array.of(dir), utf8(pairId));

/** Seals a pairing payload for one direction, as base64url of a random nonce, ciphertext and tag. */
export async function sealPairBlob(key: CryptoKey, dir: number, pairId: string, plaintext: Uint8Array): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(BLOB_NONCE_LEN));
  return toB64Url(concat(nonce, await aesSeal(key, nonce, blobAad(dir, pairId), plaintext)));
}

export async function openPairBlob(key: CryptoKey, dir: number, pairId: string, b64: string): Promise<Uint8Array> {
  const blob = fromB64Url(b64);
  if (blob.length < BLOB_NONCE_LEN + TAG_LEN) throw new Error("Bad pairing blob");
  return aesOpen(key, blob.slice(0, BLOB_NONCE_LEN), blobAad(dir, pairId), blob.slice(BLOB_NONCE_LEN));
}

/** Shows the PC that this browser holds `devicePub`'s private key, for this pairing (a 64-byte signature). */
export function signDeviceBinding(deviceSignKey: CryptoKey, transcript: Uint8Array, deviceId: string, devicePub: Uint8Array): Promise<Uint8Array> {
  return sign(deviceSignKey, concat(LABEL.device, transcript, uuidToBytes(deviceId), devicePub));
}

/** Checks the PC's signature tying its lasting key `pcPub` to this pairing and device. */
export async function verifyPcBinding(pcPub: Uint8Array, transcript: Uint8Array, pcId: string, deviceId: string, sig: Uint8Array): Promise<boolean> {
  const wellFormed = pcPub.length === 65 && pcPub[0] === 0x04 && sig.length === 64;
  if (!wellFormed) return false;
  const message = concat(LABEL.pc, transcript, uuidToBytes(pcId), pcPub, uuidToBytes(deviceId));
  return crypto.subtle.verify(ECDSA, await verifier(pcPub), buffer(sig), buffer(message));
}
