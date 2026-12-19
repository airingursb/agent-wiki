import type { Ctx } from "./context.js";

/**
 * Records a stored blob. Idempotent: bodies are content-addressed, so the same
 * hash is the same bytes (hard rule 5). Call after the bytes are in the blob
 * store and before the version row that references it.
 */
export async function recordBlob(ctx: Ctx, sha256: string, size: number): Promise<void> {
  await ctx.q
    .insertInto("blobs")
    .values({ sha256, size, created_at: ctx.now() })
    .onConflict((oc) => oc.column("sha256").doNothing())
    .execute();
}

export async function hasBlob(ctx: Ctx, sha256: string): Promise<boolean> {
  return (
    (await ctx.q
      .selectFrom("blobs")
      .select("sha256")
      .where("sha256", "=", sha256)
      .executeTakeFirst()) !== undefined
  );
}
