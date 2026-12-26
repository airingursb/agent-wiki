/** Files of web app pages: uploads waiting for a publish, and what each version has (0017, D45). */
import type { Ctx } from "./context.js";

/** Ids per `… in (…)`. */
const BATCH = 500;

function* batches<T>(items: T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += BATCH) yield items.slice(i, i + BATCH);
}

/**
 * The files among `sha256` that this person may name in a manifest, with their
 * sizes: ones they uploaded in the last 7 days, and ones a version of
 * `pageId` already has. Nothing else, so knowing a hash is never enough.
 */
export async function usableFiles(
  ctx: Ctx,
  o: { userId: string; pageId: string | null },
  sha256: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const batch of batches(sha256)) {
    const rows = await ctx.q
      .selectFrom("blobs as b")
      .select(["b.sha256", "b.size"])
      .where("b.sha256", "in", batch)
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom("blob_uploads as u")
              .select("u.sha256")
              .whereRef("u.sha256", "=", "b.sha256")
              .where("u.user_id", "=", o.userId),
          ),
          ...(o.pageId === null
            ? []
            : [
                eb.exists(
                  eb
                    .selectFrom("version_files as f")
                    .innerJoin("versions as v", "v.id", "f.version_id")
                    .select("f.sha256")
                    .whereRef("f.sha256", "=", "b.sha256")
                    .where("v.page_id", "=", o.pageId),
                ),
              ]),
        ]),
      )
      .execute();
    for (const r of rows) out.set(r.sha256, Number(r.size));
  }
  return out;
}

/** Bytes a person has uploaded that no version uses yet. */
export async function pendingBytes(ctx: Ctx, userId: string): Promise<number> {
  const row = await ctx.q
    .selectFrom("blob_uploads as u")
    .innerJoin("blobs as b", "b.sha256", "u.sha256")
    .select((eb) => eb.fn.sum<number | string | null>("b.size").as("bytes"))
    .where("u.user_id", "=", userId)
    .where("u.sha256", "not in", (eb) => eb.selectFrom("version_files").select("sha256"))
    .executeTakeFirst();
  return Number(row?.bytes ?? 0);
}

/** Call after `recordBlob`. Uploading again starts the 7 days over. */
export async function recordUpload(ctx: Ctx, userId: string, sha256: string): Promise<void> {
  await ctx.q
    .insertInto("blob_uploads")
    .values({ user_id: userId, sha256, created_at: ctx.now() })
    .onConflict((oc) => oc.columns(["user_id", "sha256"]).doUpdateSet({ created_at: ctx.now() }))
    .execute();
}

/** Records what an app version has. */
export async function linkFiles(ctx: Ctx, versionId: string, sha256: string[]): Promise<void> {
  for (const batch of batches([...new Set(sha256)])) {
    await ctx.q
      .insertInto("version_files")
      .values(batch.map((sha) => ({ version_id: versionId, sha256: sha })))
      .execute();
  }
}

/** Bytes of the app files in a space, each blob once (D45). */
export async function appFileBytes(ctx: Ctx, spaceId: string): Promise<number> {
  const row = await ctx.q
    .selectFrom("blobs")
    .select((eb) => eb.fn.sum<number | string | null>("size").as("bytes"))
    .where("sha256", "in", (eb) =>
      eb
        .selectFrom("version_files as f")
        .innerJoin("versions as v", "v.id", "f.version_id")
        .innerJoin("pages as p", "p.id", "v.page_id")
        .select("f.sha256")
        .where("p.space_id", "=", spaceId),
    )
    .executeTakeFirst();
  return Number(row?.bytes ?? 0);
}
