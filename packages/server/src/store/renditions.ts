/**
 * The renditions cache (§8.6, §13.1): one row per version, its Markdown and
 * data stored as blobs. Written by the render job (`jobs/render.ts`), read by
 * `rendition.ts`.
 */
import type { RenditionsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";

export function getRenditionRow(ctx: Ctx, versionId: string): Promise<RenditionsTable | undefined> {
  return ctx.q
    .selectFrom("renditions")
    .selectAll()
    .where("version_id", "=", versionId)
    .executeTakeFirst();
}

/**
 * Inserts the row unless the version already has one: a second render of the
 * same version (a retry, a slow attempt still unwinding) changes nothing.
 * Call after both blob rows exist. True when this call wrote the row.
 */
export async function insertRendition(ctx: Ctx, row: RenditionsTable): Promise<boolean> {
  const r = await ctx.q
    .insertInto("renditions")
    .values(row)
    .onConflict((oc) => oc.column("version_id").doNothing())
    .executeTakeFirst();
  return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
}
