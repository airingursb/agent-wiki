/**
 * Share links (§12.5, D38): secret links that turn into a per-page grant for
 * whoever redeems them while signed in. Only the sha256 of the secret is
 * stored, as with invites (D30). `uses` counts redemptions that created or
 * raised a grant and only grows through `countShareLinkUse`, a
 * compare-and-set, so concurrent redemptions never pass `max_uses`.
 */
import { newId } from "@awiki/core";
import type { ShareLinksTable } from "../db/schema.js";
import type { Ctx } from "./context.js";
import { hashSecret, randomSecret } from "./secrets.js";

export const SHARE_LINK_SECRET = /^[A-Za-z0-9_-]{43}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ShareLinkState = "active" | "used_up" | "expired" | "revoked";

/** Computed when read; `revoked` wins over the others (api/openapi.yaml › ShareLink). */
export function shareLinkState(row: ShareLinksTable, now: number): ShareLinkState {
  if (row.revoked_at !== null) return "revoked";
  if (row.uses >= row.max_uses) return "used_up";
  return row.expires_at <= now ? "expired" : "active";
}

export async function createShareLink(
  ctx: Ctx,
  input: {
    pageId: string;
    createdBy: string;
    scope: ShareLinksTable["scope"];
    maxUses: number;
    days: number;
    note: string | null;
  },
): Promise<{ link: ShareLinksTable; secret: string }> {
  const secret = randomSecret();
  const now = ctx.now();
  const link: ShareLinksTable = {
    id: newId("share_link"),
    page_id: input.pageId,
    secret_hash: hashSecret(secret),
    scope: input.scope,
    max_uses: input.maxUses,
    uses: 0,
    note: input.note,
    created_by: input.createdBy,
    created_at: now,
    expires_at: now + input.days * DAY_MS,
    last_used_at: null,
    revoked_at: null,
  };
  await ctx.q.insertInto("share_links").values(link).execute();
  return { link, secret };
}

export function getShareLink(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("share_links").selectAll().where("id", "=", id).executeTakeFirst();
}

/** A page's links, newest first, after an optional cursor; `limit + 1` rows. */
export function listShareLinks(
  ctx: Ctx,
  pageId: string,
  limit: number,
  before?: { c: number; i: string },
) {
  let q = ctx.q.selectFrom("share_links").selectAll().where("page_id", "=", pageId);
  if (before) {
    q = q.where((eb) =>
      eb.or([
        eb("created_at", "<", before.c),
        eb.and([eb("created_at", "=", before.c), eb("id", "<", before.i)]),
      ]),
    );
  }
  return q
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(limit + 1)
    .execute();
}

/** The link for a secret while it can still be used, else undefined (every failure looks the same). */
export async function findActiveShareLink(ctx: Ctx, secret: string) {
  if (!SHARE_LINK_SECRET.test(secret)) return undefined;
  const row = await ctx.q
    .selectFrom("share_links")
    .selectAll()
    .where("secret_hash", "=", hashSecret(secret))
    .executeTakeFirst();
  return row && shareLinkState(row, ctx.now()) === "active" ? row : undefined;
}

/**
 * Counts one use of an active link. False when it was used up, revoked or
 * expired in the meantime (the compare-and-set lost).
 */
export async function countShareLinkUse(ctx: Ctx, id: string): Promise<boolean> {
  const now = ctx.now();
  const r = await ctx.q
    .updateTable("share_links")
    .set((eb) => ({ uses: eb("uses", "+", 1), last_used_at: now }))
    .where("id", "=", id)
    .where((eb) => eb("uses", "<", eb.ref("max_uses")))
    .where("revoked_at", "is", null)
    .where("expires_at", ">", now)
    .executeTakeFirst();
  return Number(r.numUpdatedRows) === 1;
}

/**
 * Revokes an active link. A revoked, used-up or expired link is left as it is
 * (revoking it succeeds and changes nothing). Grants made through it stay.
 */
export async function revokeShareLink(ctx: Ctx, id: string): Promise<void> {
  const now = ctx.now();
  await ctx.q
    .updateTable("share_links")
    .set({ revoked_at: now })
    .where("id", "=", id)
    .where("revoked_at", "is", null)
    .where((eb) => eb("uses", "<", eb.ref("max_uses")))
    .where("expires_at", ">", now)
    .execute();
}
