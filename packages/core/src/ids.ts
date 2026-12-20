/**
 * Prefixed, opaque, URL-safe identifiers. The prefix says what an id names;
 * the body is random and carries no meaning.
 */
export const ID_PREFIXES = {
  page: "pg",
  version: "v",
  comment: "cm",
  asset: "ast",
  space: "sp",
  folder: "fd",
  handoff: "ho",
  token: "tk",
  user: "usr",
  session: "ses",
  invite: "inv",
  share_link: "sl",
  access_request: "ar",
  event: "ev",
  webhook: "wh",
  job: "job",
  request: "req",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

/** Lower-case Crockford base32: no i, l, o, u, so ids are easy to read aloud and copy. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const BODY_LENGTH = 12;
const BODY = `[${ALPHABET}]{${BODY_LENGTH}}`;

const KIND_BY_PREFIX = new Map<string, IdKind>(
  Object.entries(ID_PREFIXES).map(([kind, prefix]) => [prefix, kind as IdKind]),
);
const ANY_ID = new RegExp(`^([a-z]+)_(${BODY})$`);

/** Returns a new random id of the given kind, e.g. `pg_7f3k2m9qx0ab`. */
export function newId(kind: IdKind): string {
  const bytes = new Uint8Array(BODY_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let body = "";
  for (const b of bytes) body += ALPHABET[b & 31];
  return `${ID_PREFIXES[kind]}_${body}`;
}

/** Returns the kind of a well-formed id, or null. */
export function idKind(value: string): IdKind | null {
  const m = ANY_ID.exec(value);
  if (!m?.[1]) return null;
  return KIND_BY_PREFIX.get(m[1]) ?? null;
}

/** True when `value` is a well-formed id of `kind`. */
export function isId(kind: IdKind, value: string): boolean {
  return idKind(value) === kind;
}
