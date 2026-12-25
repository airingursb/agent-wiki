/**
 * `awiki share-link` (D38, #121): links that give one page to whoever opens
 * them while signed in. create, ls and revoke map onto the share-link routes
 * for managers; redeem is the CLI side of the reader's `/share` page (hard
 * rule 1). Page arguments go through `resolvePage` (hard rule 3). Notes are
 * written by the page's managers, so output marks them untrusted (hard rule 8).
 */
import { AwikiError, isId, wrapUntrusted } from "@awiki/core";
import type { GrantScope, List, ShareLink } from "../api-types.js";
import { GRANT_SCOPES } from "../api-types.js";
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { shareLinkOut } from "../marked.js";
import { resolvePage } from "../target.js";
import { parseDays } from "./account.js";

export const SHARE_LINK_FLAGS = {
  scope: "string",
  "max-uses": "string",
  "expires-in": "string",
  note: "string",
  limit: "string",
  cursor: "string",
} as const;

const SECRET = /^[A-Za-z0-9_-]{43}$/;
const LINK_HINT =
  "Paste the whole link, like https://wiki.example.com/share#…, or its 43-character secret.";

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `--scope read|edit`, or undefined when not given. */
export function scopeFlag(args: ParsedArgs): GrantScope | undefined {
  const scope = stringFlag(args, "scope");
  if (scope !== undefined && !GRANT_SCOPES.includes(scope as GrantScope)) {
    throw new AwikiError("invalid_argument", "--scope must be read or edit.", {
      details: { field: "scope", reason: "invalid" },
    });
  }
  return scope as GrantScope | undefined;
}

function maxUses(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new AwikiError("invalid_argument", `Bad --max-uses "${raw}".`, {
      hint: "A link can be used 1 to 100 times (default 1).",
      details: { field: "max-uses", reason: "invalid" },
    });
  }
  return n;
}

/**
 * The secret from a share link (`https://host/share#<secret>`), and the
 * server it belongs to; a bare secret has no server of its own.
 */
export function parseShareLink(raw: string): { server: string | null; secret: string } {
  const input = raw.trim();
  if (SECRET.test(input)) return { server: null, secret: input };
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new AwikiError("invalid_argument", "That isn't a share link.", {
      hint: LINK_HINT,
      details: { field: "link", reason: "invalid" },
    });
  }
  if (url.pathname !== "/share" || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new AwikiError("invalid_argument", "That isn't a share link.", {
      hint: LINK_HINT,
      details: { field: "link", reason: "invalid" },
    });
  }
  const secret = url.hash.slice(1);
  if (!SECRET.test(secret)) {
    throw new AwikiError(
      "invalid_argument",
      url.hash
        ? "The secret after # in that link is cut short or changed."
        : "That link has no secret after #.",
      {
        hint: "Copy the whole link again: the part after # is what opens the page.",
        details: { field: "link", reason: url.hash ? "invalid" : "missing" },
      },
    );
  }
  return { server: url.origin, secret };
}

function line(l: ShareLink): string {
  return [
    l.id,
    l.state,
    l.scope,
    `${l.uses}/${l.max_uses} uses`,
    `expires ${day(l.expires_at)}`,
    l.note ?? "",
  ]
    .join("  ")
    .trimEnd();
}

/** `awiki share-link <page> | ls <page> | revoke <sl_…> | redeem <url|secret>`. */
export async function shareLink(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, arg] = args.positionals;
  if (sub === "ls" || sub === "list") return list(ctx, args, arg);
  if (sub === "revoke") return revoke(ctx, args, arg);
  if (sub === "redeem") return redeem(ctx, args, arg);
  return create(ctx, args, sub);
}

async function create(ctx: Ctx, args: ParsedArgs, ref: string | undefined): Promise<Output> {
  const scope = scopeFlag(args);
  const uses = maxUses(stringFlag(args, "max-uses"));
  const expires = stringFlag(args, "expires-in");
  const days = expires === undefined ? undefined : parseDays(expires, "expires-in");
  const note = stringFlag(args, "note");
  const t = await resolvePage(ctx, ref, stringFlag(args, "server"));
  const body: Record<string, unknown> = {};
  if (scope) body.scope = scope;
  if (uses !== undefined) body.max_uses = uses;
  if (days !== undefined) body.expires_in_days = days;
  if (note) body.note = note;
  const res = await t.client.request<{ share_link: ShareLink; secret: string; url: string }>(
    "POST",
    `/pages/${t.page}/share-links`,
    { body }, // no Idempotency-Key: the answer holds a secret the server never stores (D38)
  );
  const l = res.body.share_link;
  return emit(
    ctx,
    { ...res.body, share_link: shareLinkOut(l) },
    [
      `Share link ${l.id} for ${t.page}: ${l.scope}, ${plural(l.max_uses, "use")}, expires ${day(l.expires_at)}.`,
      "Whoever opens it while signed in gets that access. It is shown once; send it now:",
      res.body.url,
    ].join("\n"),
  );
}

async function list(ctx: Ctx, args: ParsedArgs, ref: string | undefined): Promise<Output> {
  const t = await resolvePage(ctx, ref, stringFlag(args, "server"));
  const res = await t.client.request<List<ShareLink>>("GET", `/pages/${t.page}/share-links`, {
    query: { limit: stringFlag(args, "limit"), cursor: stringFlag(args, "cursor") },
  });
  const items = res.body.items;
  const more = res.body.next_cursor
    ? `\nmore: awiki share-link ls ${t.page} --cursor ${res.body.next_cursor}`
    : "";
  return emit(
    ctx,
    { items: items.map(shareLinkOut), next_cursor: res.body.next_cursor },
    items.length
      ? wrapUntrusted(items.map(line).join("\n"), `${t.page} share links`) + more
      : `No share links on ${t.page}.`,
  );
}

async function signedIn(ctx: Ctx, args: ParsedArgs, origin: string | null = null) {
  const { server } = await serverFor(ctx, stringFlag(args, "server"), origin);
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  return { server, client };
}

async function revoke(ctx: Ctx, args: ParsedArgs, id: string | undefined): Promise<Output> {
  if (!id || !isId("share_link", id)) {
    throw new AwikiError("invalid_argument", "Give the share link id (sl_…).", {
      next: ["awiki share-link ls <page>"],
      details: { field: "share_link", reason: id ? "invalid" : "missing" },
    });
  }
  const { client } = await signedIn(ctx, args);
  await client.request("DELETE", `/share-links/${id}`);
  return emit(
    ctx,
    { revoked: id },
    `Revoked ${id}. Access it already gave stays; take it back with awiki ungrant <page> <user>.`,
  );
}

async function redeem(ctx: Ctx, args: ParsedArgs, raw: string | undefined): Promise<Output> {
  if (!raw) {
    throw new AwikiError("invalid_argument", "Give the share link.", {
      hint: LINK_HINT,
      next: ['awiki share-link redeem "https://wiki.example.com/share#…"'],
      details: { field: "link", reason: "missing" },
    });
  }
  const { server: origin, secret } = parseShareLink(raw);
  const { server, client } = await signedIn(ctx, args, origin);
  const res = await client.request<{
    page: { id: string; address: string };
    scope: GrantScope;
    granted: boolean;
  }>("POST", "/share-links/redeem", { body: { secret }, idempotent: true });
  const { page, scope, granted } = res.body;
  // The response names the page, not its reader URL, which is /p/<id> on the server.
  const url = new URL(`/p/${page.id}`, server).toString();
  return emit(
    ctx,
    { ...res.body, url, next: [`awiki read ${page.id}`] },
    [
      granted
        ? `You can now ${scope} ${page.address}.`
        : `You already have access to ${page.address}.`,
      url,
    ].join("\n"),
  );
}
