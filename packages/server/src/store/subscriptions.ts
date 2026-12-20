import type { SubscriptionsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";

/** Page subscriptions (0009, D37): a user follows a page they don't own. */
export function getSubscription(
  ctx: Ctx,
  userId: string,
  pageId: string,
): Promise<SubscriptionsTable | undefined> {
  return ctx.q
    .selectFrom("subscriptions")
    .selectAll()
    .where("user_id", "=", userId)
    .where("page_id", "=", pageId)
    .executeTakeFirst();
}

/** Follows a page; following again keeps the first `created_at`. */
export async function subscribe(
  ctx: Ctx,
  userId: string,
  pageId: string,
): Promise<SubscriptionsTable> {
  await ctx.q
    .insertInto("subscriptions")
    .values({ user_id: userId, page_id: pageId, created_at: ctx.now() })
    .onConflict((oc) => oc.columns(["user_id", "page_id"]).doNothing())
    .execute();
  return (await getSubscription(ctx, userId, pageId)) as SubscriptionsTable;
}

export async function unsubscribe(ctx: Ctx, userId: string, pageId: string): Promise<void> {
  await ctx.q
    .deleteFrom("subscriptions")
    .where("user_id", "=", userId)
    .where("page_id", "=", pageId)
    .execute();
}
