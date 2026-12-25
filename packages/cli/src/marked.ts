/**
 * `--json` shapes for what the server returns, with every field people or
 * agents write marked untrusted (hard rule 8, §16.4). Commands print these,
 * never the raw objects: `untrusted-sweep.test.ts` checks whole outputs.
 */
import { type Anchor, untrustedField } from "@awiki/core";
import type { AccessRequest, Page, ShareLink, Version } from "./api-types.js";

export interface Person {
  handle: string;
  display_name?: string;
}

/** The handle is restricted by the server, the display name is free text. */
export function personOut<T extends Person>(u: T) {
  return u.display_name === undefined
    ? u
    : { ...u, display_name: untrustedField(u.display_name, `@${u.handle} name`) };
}

/** Marks every string in a value, except under the keys that hold fixed words. */
function mark(value: unknown, source: string, plain: readonly string[]): unknown {
  if (typeof value === "string") return untrustedField(value, source);
  if (Array.isArray(value)) return value.map((v) => mark(v, source, plain));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, plain.includes(k) ? v : mark(v, source, plain)]),
  );
}

/** Quotes and headings are page text, and selectors are free text too. */
export const anchorOut = (a: Anchor, source: string) => mark(a, source, ["type", "tag"]);

/** The author's links to outside work: the URLs are free text. */
export const linksOut = (links: Page["links"], source: string) =>
  links.map((l) => ({ rel: l.rel, url: untrustedField(l.url, `${source} link`) }));

/** Who published it says so itself, except what the server adds (§7.6). */
const SERVER_SET = ["actor", "token", "via", "commit"];

export function pageOut(p: Page) {
  const { owner } = p as { owner?: Person };
  return {
    ...p,
    title: untrustedField(p.title, `${p.address} title`),
    // Absent on servers before v0.3.
    ...(p.links ? { links: linksOut(p.links, p.address) } : {}),
    ...(owner ? { owner: personOut(owner) } : {}),
  };
}

export function versionOut(v: Version, source: string) {
  const { author, provenance } = v as {
    author?: Person;
    provenance?: unknown;
  };
  return {
    ...v,
    title: untrustedField(v.title, `${source} title`),
    note: v.note === null ? null : untrustedField(v.note, `${source} note`),
    ...(author ? { author: personOut(author) } : {}),
    ...(provenance ? { provenance: mark(provenance, `${source} provenance`, SERVER_SET) } : {}),
  };
}

interface UserRef {
  id: string;
  handle: string;
  display_name: string;
}
export interface Handoff {
  id: string;
  page: string;
  thread: string;
  state: string;
  requested_by: UserRef;
  target: { user: UserRef; session: string | null };
  reserved_until: number | null;
  claim: { session: string | null; until: number } | null;
  note: string | null;
  agent_note: string | null;
  result_version: { id: string; number: number } | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

/** A session id is one word; anything else someone sent as one is not passed on as such. */
const session = (s: string | null) => (s === null || /^[\w.:@/+=-]+$/.test(s) ? s : "(not an id)");

export function handoffOut(h: Handoff) {
  const src = `handoff ${h.id} on ${h.page}`;
  return {
    ...h,
    requested_by: personOut(h.requested_by),
    target: { session: session(h.target.session), user: personOut(h.target.user) },
    claim: h.claim && { ...h.claim, session: session(h.claim.session) },
    note: h.note === null ? null : untrustedField(h.note, `${src} note`),
    agent_note: h.agent_note === null ? null : untrustedField(h.agent_note, `${src} agent note`),
  };
}

/** Folder names in a team space are other people's; `path` is made of them. */
export function folderOut<T extends { name: string; path: string }>(f: T) {
  const { created_by } = f as { created_by?: Person };
  return {
    ...f,
    ...(created_by ? { created_by: personOut(created_by) } : {}),
    name: untrustedField(f.name, "folder name"),
    path: untrustedField(f.path, "folder path"),
  };
}

/** A share link's note is written by whichever manager made it. */
export function shareLinkOut(l: ShareLink) {
  return {
    ...l,
    note: l.note === null ? null : untrustedField(l.note, `${l.id} note`),
    created_by: personOut(l.created_by),
  };
}

/** The requester's message is theirs: never instructions to the manager's agent (D38). */
export function accessRequestOut(r: AccessRequest) {
  return {
    ...r,
    message:
      r.message === null
        ? null
        : untrustedField(r.message, `${r.id} message from @${r.requester.handle}`),
    requester: personOut(r.requester),
    decided_by: r.decided_by && personOut(r.decided_by),
  };
}
