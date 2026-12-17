import { generateIdentityKeyPair } from "./crypto";
import type { RemoteRole } from "./types";

// Pairings live in this browser's IndexedDB, with private keys the browser won't let out.

/** The database and store names; existing pairings are found by them, so they never change. */
const DATABASE = "voidmanager-remote-v1";
const STORE = "kv";
const PCS = "pcs";

/** How long a re-pairing may go without a session before the other device is tried again (and the
 * two keep alternating until one of them gets one). */
export const UNCONFIRMED_FALLBACK_MS = 15 * 60_000;

/** What this browser needs to prove itself to one PC as one device. */
export type PairedDevice = {
  deviceId: string;
  keyPair: CryptoKeyPair;
  roomToken: string;
  role: RemoteRole;
};

/** A paired PC with the device this browser uses for it (and it alone). After a re-pairing,
 * `previous` keeps the device it replaced until one of the two has had a session; `addedAt` is
 * when the current device took over. */
export type PairedPc = PairedDevice & {
  pcId: string;
  pcName: string;
  pcPubB64: string;
  relayUrl: string;
  addedAt: number;
  previous?: PairedDevice;
};

/** A new device to pair with. */
export type DeviceIdentity = {
  deviceId: string;
  keyPair: CryptoKeyPair;
  publicKeyRaw: Uint8Array;
};

/** A new device id and key for one PC, so no two PCs (and not the relay) can tell they're the same browser. */
export async function newDeviceIdentity(): Promise<DeviceIdentity> {
  const { keyPair, publicKeyRaw } = await generateIdentityKeyPair();
  return { deviceId: crypto.randomUUID(), keyPair, publicKeyRaw };
}

let database: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab upgrading, or the browser closing it: open afresh next time.
      db.onversionchange = () => {
        db.close();
        database = null;
      };
      db.onclose = () => {
        database = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Another tab of this dashboard is holding its encrypted storage. Close the other tabs and try again."));
  }).catch((error: unknown) => {
    database = null;
    throw error;
  });
  return database;
}

const asRole = (role: unknown): RemoteRole => (role === "control" ? "control" : "readonly");

function looksLikeDevice(value: unknown): value is PairedDevice {
  if (!value || typeof value !== "object") return false;
  const device = value as Partial<PairedDevice>;
  return typeof device.deviceId === "string" && typeof device.roomToken === "string" && device.keyPair?.privateKey instanceof CryptoKey;
}

function looksLikePc(value: unknown): value is PairedPc {
  if (!looksLikeDevice(value)) return false;
  const pc = value as Partial<PairedPc>;
  return [pc.pcId, pc.pcName, pc.pcPubB64, pc.relayUrl].every((field) => typeof field === "string");
}

/** The stored list with anything malformed left out and roles made safe. */
function readStored(stored: unknown): PairedPc[] {
  if (!Array.isArray(stored)) return [];
  return stored.filter(looksLikePc).map((pc) => ({
    ...pc,
    role: asRole(pc.role),
    previous: looksLikeDevice(pc.previous) ? { ...pc.previous, role: asRole(pc.previous.role) } : undefined,
  }));
}

/** Applies `change` to the stored list in one transaction; null from `change` means leave it as it
 * is. Resolves with what's stored afterwards (null when nothing changed), once committed. */
async function updateStored(change: (list: PairedPc[]) => PairedPc[] | null): Promise<PairedPc[] | null> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    let result: PairedPc[] | null = null;
    const read = store.get(PCS);
    read.onsuccess = () => {
      const current = readStored(read.result);
      try {
        result = change(current);
      } catch (error) {
        transaction.abort();
        reject(error);
        return;
      }
      if (result && result !== current) store.put(result, PCS);
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error("The storage change was cancelled"));
  });
}

export async function loadPairedPcs(): Promise<PairedPc[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const read = db.transaction(STORE, "readonly").objectStore(STORE).get(PCS);
    read.onsuccess = () => resolve(readStored(read.result));
    read.onerror = () => reject(read.error);
  });
}

const deviceOf = ({ deviceId, keyPair, roomToken, role }: PairedPc): PairedDevice => ({ deviceId, keyPair, roomToken, role });

/** The other devices this browser holds for the same PC (same id and key) as `pc`; a re-pairing
 * proves each of them to the PC so it can let them go. */
export function devicesReplacedBy(list: PairedPc[], pc: Pick<PairedPc, "pcId" | "pcPubB64" | "deviceId">): PairedDevice[] {
  const stored = list.find((other) => other.pcId === pc.pcId && other.pcPubB64 === pc.pcPubB64 && other.deviceId !== pc.deviceId);
  if (!stored) return [];
  const held = stored.previous ? [deviceOf(stored), stored.previous] : [deviceOf(stored)];
  return held.filter((device) => device.deviceId !== pc.deviceId);
}

/** Why `pc` can't be saved next to `list`, or null if it can: a PC with its id is already saved with
 * another key, or the last re-pairing of it hasn't had a session yet, so the PC may still know
 * either device. */
export function whyNotStored(list: PairedPc[], pc: Pick<PairedPc, "pcId" | "pcPubB64">): string | null {
  const stored = list.find((other) => other.pcId === pc.pcId);
  if (!stored) return null;
  const name = stored.pcName;
  if (stored.pcPubB64 !== pc.pcPubB64) {
    return `This PC says it is "${name}", but "${name}" is already paired with a different key. If you replaced that PC, forget "${name}" first.`;
  }
  if (stored.previous) {
    return `The last pairing with "${name}" hasn't connected yet. Open "${name}" here while Cobra runs on it until it connects, or forget it first, then pair again.`;
  }
  return null;
}

/** Saves a new pairing, unless `whyNotStored` objects. Re-pairing keeps the replaced device as
 * `previous` until one of them has had a session. */
export async function upsertPairedPc(pc: PairedPc): Promise<PairedPc[]> {
  const saved = await updateStored((list) => {
    const refusal = whyNotStored(list, pc);
    if (refusal) throw new Error(refusal);
    const replaced = list.find((other) => other.pcId === pc.pcId && other.deviceId !== pc.deviceId);
    const others = list.filter((other) => other.pcId !== pc.pcId);
    return [{ ...pc, previous: replaced ? deviceOf(replaced) : undefined }, ...others];
  });
  return saved ?? [];
}

/** One device of a re-pairing (`deviceId`) has had a session, so it stays and the other is dropped.
 * Returns the stored list either way, so a tab with an outdated copy can catch up. */
export async function confirmPairedPc(pcId: string, deviceId: string): Promise<PairedPc[]> {
  const saved = await updateStored((list) => {
    const pc = list.find((other) => other.pcId === pcId && (other.deviceId === deviceId || other.previous?.deviceId === deviceId));
    if (!pc?.previous) return list;
    const winner = pc.deviceId === deviceId ? pc : { ...pc, ...pc.previous };
    return list.map((other) => (other === pc ? { ...winner, previous: undefined } : other));
  });
  return saved ?? [];
}

/** Re-pairings still without a session `UNCONFIRMED_FALLBACK_MS` after the current device took over
 * switch to the other device, keeping both, since the PC may still know either. Null if none did. */
export function fallBackStale(list: PairedPc[], now: number): PairedPc[] | null {
  const due = (pc: PairedPc) => pc.previous !== undefined && now - pc.addedAt >= UNCONFIRMED_FALLBACK_MS;
  if (!list.some(due)) return null;
  return list.map((pc) => (due(pc) ? { ...pc, ...pc.previous!, addedAt: now, previous: deviceOf(pc) } : pc));
}

export function fallBackStalePairings(now: number): Promise<PairedPc[] | null> {
  return updateStored((list) => fallBackStale(list, now));
}

export async function removePairedPc(pcId: string): Promise<PairedPc[]> {
  return (await updateStored((list) => list.filter((pc) => pc.pcId !== pcId))) ?? [];
}

/** Served from this computer, as during development. */
export function isLocalDashboard(): boolean {
  if (typeof window === "undefined") return false;
  return ["localhost", "127.0.0.1"].includes(window.location.hostname);
}

/** The relay this page talks to: always its own host's, except that a local build may be pointed
 * elsewhere with `?relay=`. */
export function defaultRelayUrl(): string {
  if (!isLocalDashboard()) {
    // The page and its relay share an origin (server/remote-relay/README.md).
    return `wss://${window.location.host}/ws/remote`;
  }
  const asked = new URLSearchParams(window.location.search).get("relay");
  const acceptable = asked && ["wss://", "ws://localhost", "ws://127.0.0.1"].some((start) => asked.startsWith(start));
  return acceptable ? asked : "ws://127.0.0.1:8788/ws/remote";
}

/** "iPhone · Safari" and the like, as a starting name for this device. */
export function detectDeviceLabel(): string {
  const agent = navigator.userAgent || "";
  const first = (rules: [RegExp, string][], fallback: string) => rules.find(([pattern]) => pattern.test(agent))?.[1] ?? fallback;
  const system = first([[/iPhone/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/Mac OS X/, "Mac"], [/Windows/, "Windows"]], "Browser");
  const browser = first([[/Edg\//, "Edge"], [/Firefox\//, "Firefox"], [/Chrome\//, "Chrome"], [/Safari\//, "Safari"]], "Web");
  return `${system} · ${browser}`;
}
