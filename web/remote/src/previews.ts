import type { RemotePreviewTarget } from "./types";

// Live pictures of clients: which ones were asked for, reading their headers, and pacing the acks.

/** How long after asking a PC may still send pictures we no longer want, before that counts against it. */
const GRACE_MS = 2_000;
/** Asking is retried this many times, each with this long to answer. */
export const PREVIEW_RETRIES = 5;
export const PREVIEW_RPC_MS = 8_000;
/** The longest an unconfirmed ask can take with every retry and the waits between them. */
const ASK_MS = GRACE_MS + PREVIEW_RETRIES * PREVIEW_RPC_MS + (2 ** (PREVIEW_RETRIES - 1) - 1) * 1_000;
/** The PC sends at most this many pictures a second, so acks are paced to match. */
const ACKS_PER_SEC = 90;

/** The pictures asked for: those wanted now (`keep`), those wanted just before (`recent`), when that
 * changed, and whether the PC has confirmed it. */
export type PreviewTargets = { keep: Set<string>; recent: Set<string>; changedAt: number; confirmed: boolean };

/** Whether a change of targets may still be on its way to the PC, so pictures of the previous
 * targets are excused. */
export function inFlight(targets: PreviewTargets, now: number): boolean {
  return now - targets.changedAt < (targets.confirmed ? GRACE_MS : ASK_MS);
}

/** New targets after `previous`. Asking again before the PC confirmed keeps the first ask's time. */
export function nextTargets(previous: PreviewTargets | undefined, wanted: RemotePreviewTarget[], now: number): PreviewTargets {
  const recent = new Set(previous?.keep);
  if (previous && inFlight(previous, now)) previous.recent.forEach((id) => recent.add(id));
  const changedAt = previous && !previous.confirmed ? previous.changedAt : now;
  return { keep: new Set(wanted.map((target) => target.instanceId)), recent, changedAt, confirmed: false };
}

/** A picture message: `[0x02][id length][instance id][seq, u32 LE][age ms, u32 LE][status][JPEG]`. */
export type PictureHeader = { instanceId: string; seq: number; ageMs: number; status: number; jpeg: Uint8Array };

export function readPicture(plaintext: Uint8Array): PictureHeader | null {
  const idLength = plaintext[1];
  const headerEnd = 2 + idLength + 9;
  if (plaintext.length < 11 || plaintext.length < headerEnd) return null;
  const fields = new DataView(plaintext.buffer, plaintext.byteOffset + 2 + idLength, 9);
  return {
    instanceId: new TextDecoder().decode(plaintext.slice(2, 2 + idLength)),
    seq: fields.getUint32(0, true),
    ageMs: fields.getUint32(4, true),
    status: fields.getUint8(8),
    jpeg: plaintext.slice(headerEnd),
  };
}

/** A token bucket for acks to one PC. */
export class AckBudget {
  private tokens = ACKS_PER_SEC;
  private at = Date.now();

  /** Takes a token (0), or says how many ms until there is one. */
  take(): number {
    const now = Date.now();
    this.tokens = Math.min(ACKS_PER_SEC, this.tokens + ((now - this.at) / 1000) * ACKS_PER_SEC);
    this.at = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil(((1 - this.tokens) / ACKS_PER_SEC) * 1000));
  }
}
