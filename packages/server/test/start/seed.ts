import type { RenditionsTable, VersionsTable } from "../../src/db/schema.js";
import {
  appendVersion,
  type BlobStore,
  createUser,
  type Db,
  insertPage,
  recordBlob,
  transaction,
} from "../../src/index.js";
import { renderVersion } from "../../src/jobs/render.js";
import type { TestClock } from "../store/harness.js";
import { uniq } from "../store/harness.js";

/**
 * Publishes one page per body the way the publish flow does: blob first, then
 * the rows (I3). `again` adds a second version to the first page reusing the
 * first body, so one blob is named by two versions.
 */
export async function seedPages(
  db: Db,
  clock: TestClock | { now(): number },
  blobs: BlobStore,
  bodies: string[],
  again = false,
): Promise<{ versions: VersionsTable[]; shas: string[] }> {
  const { user, space } = await transaction(
    db,
    (ctx) => createUser(ctx, { handle: uniq("u"), displayName: "Seed" }),
    clock,
  );
  const versions: VersionsTable[] = [];
  const shas: string[] = [];
  for (const body of bodies) {
    const ref = await blobs.put(new TextEncoder().encode(body));
    shas.push(ref.sha256);
    const v = await transaction(
      db,
      async (ctx) => {
        await recordBlob(ctx, ref.sha256, ref.size);
        const page = await insertPage(ctx, {
          spaceId: space.id,
          slug: uniq("p"),
          title: "Seeded",
          kind: "html",
          ownerId: user.id,
          visibility: "private",
        });
        return appendVersion(ctx, page, {
          kind: "html",
          title: "Seeded",
          bodySha256: ref.sha256,
          bodySize: ref.size,
          authorId: user.id,
          baseVersionId: null,
          forced: false,
          provenance: { actor_id: user.id },
        });
      },
      clock,
    );
    versions.push(v);
  }
  if (again && versions[0]) {
    const first = versions[0];
    const v2 = await transaction(
      db,
      async (ctx) => {
        const page = await ctx.q
          .selectFrom("pages")
          .selectAll()
          .where("id", "=", first.page_id)
          .executeTakeFirstOrThrow();
        return appendVersion(ctx, page, {
          kind: "html",
          title: "Seeded again",
          bodySha256: first.body_sha256,
          bodySize: first.body_size,
          authorId: user.id,
          baseVersionId: first.id,
          forced: false,
          provenance: { actor_id: user.id },
        });
      },
      clock,
    );
    versions.push(v2);
  }
  return { versions, shas };
}

/** Runs the render job for each version, as the worker does, and returns the rows it stored. */
export async function seedRenditions(
  db: Db,
  clock: TestClock | { now(): number },
  blobs: BlobStore,
  versionIds: string[],
): Promise<RenditionsTable[]> {
  const rows: RenditionsTable[] = [];
  for (const id of versionIds) {
    await renderVersion({ db, blobs, clock }, id, new AbortController().signal);
    rows.push(
      await db.kysely
        .selectFrom("renditions")
        .selectAll()
        .where("version_id", "=", id)
        .executeTakeFirstOrThrow(),
    );
  }
  return rows;
}
