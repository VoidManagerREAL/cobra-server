import type { ParsedInput, RemoteEvent } from "./types";

// Everything the PC sends is decrypted and then checked here, field by field, before the page reads
// it. A message that doesn't match is dropped, never half-used.

type Guard = (value: unknown) => boolean;

/** No list from the PC is trusted to be longer than this. */
const LIST_LIMIT = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const is = {
  text: ((value) => typeof value === "string") as Guard,
  number: ((value) => typeof value === "number" && Number.isFinite(value)) as Guard,
  flag: ((value) => typeof value === "boolean") as Guard,
  /** Missing or null is fine; otherwise `guard` must hold. */
  maybe: (guard: Guard): Guard => (value) => value === undefined || value === null || guard(value),
  list: (guard: Guard): Guard => (value) => Array.isArray(value) && value.length <= LIST_LIMIT && value.every(guard),
  either: (...choices: string[]): Guard => (value) => typeof value === "string" && choices.includes(value),
  /** An object with at least these fields, each passing its guard. */
  shape: (fields: Record<string, Guard>): Guard => (value) => isRecord(value) && Object.keys(fields).every((name) => fields[name](value[name])),
  /** A tagged union: `tag` names the variant, whose guard then checks the whole object. */
  variant: (tag: string, variants: Record<string, Guard>): Guard => (value) => {
    if (!isRecord(value)) return false;
    const which = value[tag];
    return typeof which === "string" && Object.hasOwn(variants, which) && variants[which](value);
  },
};

const { text, number, flag, maybe, list, either, shape, variant } = is;
const nothingMore = shape({});

const account = shape({
  id: number,
  username: text,
  displayName: text,
  alias: text,
  color: maybe(text),
  main: flag,
  status: either("unknown", "valid", "invalid", "challenged"),
  groupIds: list(number),
});
const group = shape({ id: number, name: text });
const favourite = shape({ id: number, name: text, placeId: maybe(number) });
const limits = shape({ cpuCap: maybe(number), eco: flag, trimEveryMin: maybe(number), affinity: maybe(number) });
const client = shape({
  id: text,
  accountId: number,
  state: either("starting", "joining", "inGame", "disconnected", "exited"),
  target: shape({ kind: text, placeId: maybe(number) }),
  placeId: maybe(number),
  startedAt: number,
  endedAt: maybe(number),
  note: maybe(text),
  limits,
  antiAfk: flag,
  fpsCap: maybe(number),
  relaunching: flag,
});
const usage = shape({
  instanceId: text,
  pid: number,
  cpuPct: maybe(number),
  memoryMb: number,
  privateMb: number,
  readBps: maybe(number),
  writeBps: maybe(number),
  gpuPct: maybe(number),
  gpuMemMb: maybe(number),
});
const pcUsage = shape({ cpuPct: maybe(number), memUsedMb: number, memTotalMb: number });
const stage = variant("kind", {
  queued: nothingMore,
  ticket: nothingMore,
  starting: nothingMore,
  joining: nothingMore,
  inGame: nothingMore,
  done: nothingMore,
  cancelled: nothingMore,
  failed: shape({ message: text }),
});
const batchItem = shape({ accountId: number, userId: number, stage, instanceId: maybe(text) });
const batch = shape({ batchId: text, done: flag, items: list(batchItem) });
const crash = shape({ id: number, accountId: number, kind: either("crash", "disconnect", "hang", "mem", "timed"), at: number, reason: maybe(text) });
const savedMacro = shape({ id: text, name: text, running: flag });
const snapshot = shape({
  pcName: text,
  appVersion: text,
  role: either("control", "readonly"),
  vaultLocked: flag,
  windowsLocked: flag,
  accounts: list(account),
  groups: list(group),
  favourites: list(favourite),
  instances: list(client),
  metrics: list(usage),
  systemUsage: maybe(pcUsage),
  bulkProgress: maybe(batch),
  shutdownAt: maybe(number),
  crashes: list(crash),
  // A 1.0 PC doesn't send macros.
  macros: maybe(list(savedMacro)),
});
const itemsOf = (guard: Guard) => shape({ items: list(guard) });
const page = variant("list", {
  groups: itemsOf(group),
  favourites: itemsOf(favourite),
  instances: itemsOf(client),
  metrics: itemsOf(usage),
  crashes: itemsOf(crash),
  bulkItems: itemsOf(batchItem),
});
const event = variant("t", {
  snapshot: shape({ batch: number, data: snapshot }),
  accountsUpdated: shape({ batch: number, accounts: list(account), groups: list(group) }),
  accountsPage: shape({ batch: number, offset: number, accounts: list(account) }),
  page: shape({ batch: number, offset: number, page }),
  instancesUpdated: shape({ batch: number, instances: list(client) }),
  metricsUpdated: shape({ batch: number, metrics: list(usage), systemUsage: maybe(pcUsage), windowsLocked: flag, vaultLocked: flag, shutdownAt: maybe(number) }),
  bulkProgress: shape({ batch: number, progress: batch }),
  rpcResult: shape({ reqId: number, ok: flag, error: maybe(text), code: maybe(text) }),
  notice: shape({ error: flag, message: text }),
  webRtcSignal: shape({ instanceId: text }),
});

const target = variant("kind", {
  place: shape({ placeId: number, launchData: maybe(text) }),
  server: shape({ placeId: number, jobId: text }),
  privateLink: shape({ placeId: number, linkCode: text }),
  privateAccess: shape({ placeId: number, accessCode: text }),
  shareLink: shape({ code: text, linkType: text }),
  shareLinkV2: shape({ code: text }),
  universe: shape({ universeId: number }),
  followUser: shape({ userId: number }),
});
const parsed = variant("kind", {
  target: shape({ target }),
  jobIdOnly: shape({ jobId: text }),
  username: shape({ name: text }),
  invalid: shape({ reason: text }),
  unsupported: shape({ reason: text }),
});

/** A decrypted event from the PC, if every field the page reads is what it should be. */
export function parseEvent(value: unknown): RemoteEvent | null {
  return event(value) ? (value as RemoteEvent) : null;
}

/** The `parsed` part of a `targetParse` answer, if well-formed. */
export function parseTargetParse(data: unknown): ParsedInput | null {
  if (!isRecord(data) || !parsed(data.parsed)) return null;
  return data.parsed as ParsedInput;
}

// Names. A PC's name is chosen on the PC, so on a phone it's shown only after anything that could
// hide or disguise text is taken out.

/** Characters that draw nothing or reorder text: controls, format and separator characters, and
 * the blanks some scripts use as filler. */
const INVISIBLE = new RegExp(
  ["\\p{Cc}", "\\p{Cf}", "\\p{Zl}", "\\p{Zp}", "\\u034F", "\\u115F", "\\u1160", "\\u17B4", "\\u17B5", "\\u180B-\\u180F", "\\u2800", "\\u3164", "\\uFE00-\\uFE0F", "\\uFFA0"].map((part) => `[${part}]`).join("|"),
  "gu",
);

/** A PC name ready to show: invisible characters gone, piled-up combining marks cut to one,
 * whitespace collapsed. */
export function cleanName(name: string): string {
  return name.replace(INVISIBLE, "").replace(/(\p{M})\p{M}+/gu, "$1").replace(/\s+/gu, " ").trim();
}

/** Letters from other scripts that look like Latin ones, as pairs: the look-alike, then the letter. */
const LOOKALIKE_PAIRS = [
  "аaвbеeёeкkмmнhоoрpсcтtуyхx", // Cyrillic
  "іiїiјjѕsԁdӏlɡg", // more Cyrillic, and Latin script g
  "αaβbεeηnιiκkνvοoρpτtυuχx", // Greek
  "օoսuհhոnցgքpզq", // Armenian
  "ᎪaᏴbᏟcᎠdᎬeᏀgᎻhᎫjᏦkᏞlᎷmᏢpᎡrᏚsᎢtᏙvᏔwᏃz", // Cherokee capitals, also matched once lowercased
];
const LOOKALIKE = new Map<string, string>();
for (const pairs of LOOKALIKE_PAIRS) {
  const letters = [...pairs];
  for (let i = 0; i + 1 < letters.length; i += 2) {
    LOOKALIKE.set(letters[i], letters[i + 1]);
    LOOKALIKE.set(letters[i].toLowerCase(), letters[i + 1]);
  }
}

/** What two PC names are compared by: cleaned, NFKC-folded, lowercased, look-alikes replaced and
 * spaces dropped, so names that merely look the same are caught. */
export function nameKey(name: string): string {
  const folded = cleanName(name).normalize("NFKC").toLowerCase();
  return Array.from(folded, (letter) => LOOKALIKE.get(letter) ?? letter).join("").replace(/\s+/gu, "");
}

/** The most characters of a PC's name that are shown. */
export const MAX_PC_NAME = 64;

/** A PC name cleaned and cut to `MAX_PC_NAME` characters. */
export function shownName(name: string): string {
  return [...cleanName(name)].slice(0, MAX_PC_NAME).join("");
}
