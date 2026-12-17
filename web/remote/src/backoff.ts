/** A connection that stayed up this long counts as having worked. */
const STABLE_MS = 30_000;
/** Where the backoff starts again after a connection that worked. */
const AFTER_STABLE_ATTEMPT = 2;
const FIRST_CEILING_MS = 2_000;
const LAST_CEILING_MS = 60_000;

/** How long to wait before reconnection attempt `attempt`: half a second plus a random part of a
 * ceiling that doubles from 2 s to a minute ("full jitter", so dashboards don't retry in step). */
export function reconnectDelay(attempt: number, random = Math.random): number {
  const ceiling = Math.min(LAST_CEILING_MS, FIRST_CEILING_MS * 2 ** Math.min(attempt, 5));
  return Math.round(500 + random() * ceiling);
}

/** The attempt to continue from after a socket that stayed open `upMs` closed. Like the PC, only a
 * connection that lasted `STABLE_MS` starts over, and even then a couple of steps in, so a relay
 * that accepts sockets and drops them doesn't have every dashboard retrying each second. */
export function backoffAfterClose(attempt: number, upMs: number): number {
  return upMs >= STABLE_MS ? AFTER_STABLE_ATTEMPT : attempt;
}
