import type { PageLink } from "@awiki/core";
import type { Ctx } from "./context.js";

/** Page links (0012, §15.6): the author's, in their order. */
export async function getPageLinks(ctx: Ctx, pageId: string): Promise<PageLink[]> {
  return ctx.q
    .selectFrom("page_links")
    .select(["rel", "url"])
    .where("page_id", "=", pageId)
    .orderBy("position")
    .execute();
}

/** Replaces a page's links. Run in the write's transaction. */
export async function setPageLinks(
  ctx: Ctx,
  pageId: string,
  links: readonly PageLink[],
  userId: string,
): Promise<void> {
  await ctx.q.deleteFrom("page_links").where("page_id", "=", pageId).execute();
  if (links.length === 0) return;
  await ctx.q
    .insertInto("page_links")
    .values(
      links.map((l, position) => ({
        page_id: pageId,
        url: l.url,
        rel: l.rel,
        position,
        created_by: userId,
        created_at: ctx.now(),
      })),
    )
    .execute();
}
