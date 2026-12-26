import { AwikiError, newId } from "@awiki/core";
import type { PagesTable, VersionsTable } from "../db/schema.js";
import { type Ctx, isUniqueViolation, json } from "./context.js";
import { enqueueCover } from "./exports.js";
import { enqueueRender } from "./render-jobs.js";

/** Who and where a write came from (AGENTS.md › Provenance). Stored as JSON. */
export interface Provenance {
  actor_id: string;
  token_id?: string | null;
  host?: string | null;
  cwd?: string | null;
  source_path?: string | null;
  git_commit?: string | null;
  agent_session?: string | null;
  client?: string | null;
  forced?: boolean;
}

export function getVersion(ctx: Ctx, id: string) {
  return ctx.q.selectFrom("versions").selectAll().where("id", "=", id).executeTakeFirst();
}

export function getVersionByNumber(ctx: Ctx, pageId: string, number: number) {
  return ctx.q
    .selectFrom("versions")
    .selectAll()
    .where("page_id", "=", pageId)
    .where("number", "=", number)
    .executeTakeFirst();
}

/** Newest first; `before` is a version number cursor. Fetches `limit + 1`. */
export function listVersions(ctx: Ctx, pageId: string, o: { before?: number; limit: number }) {
  let q = ctx.q.selectFrom("versions").selectAll().where("page_id", "=", pageId);
  if (o.before !== undefined) q = q.where("number", "<", o.before);
  return q
    .orderBy("number", "desc")
    .limit(o.limit + 1)
    .execute();
}

export interface NewVersion {
  kind: VersionsTable["kind"];
  title: string;
  bodySha256: string;
  bodySize: number;
  note?: string | null;
  authorId: string;
  tokenId?: string | null;
  /** The version the writer started from; null for the first version or a forced write without one. */
  baseVersionId: string | null;
  forced: boolean;
  provenance: Provenance;
}

/**
 * Appends version `live_number + 1` and moves the live pointer, in one
 * compare-and-set (hard rules 4 and 5). Run inside the publish transaction,
 * after the blob row exists.
 *
 * - Not forced: `baseVersionId` must equal the live version (null for a page
 *   with no versions), else `409 conflict` `stale_base` with the live id.
 * - Forced: the base is recorded as given; the write wins.
 * - Schedules the version's render job (`render:v_…`, D42).
 * - The pointer update is conditional on the live number we read, so a
 *   concurrent writer that slipped in between makes this one fail with
 *   `stale_base` instead of silently overwriting.
 */
export async function appendVersion(
  ctx: Ctx,
  given: PagesTable,
  input: NewVersion,
): Promise<VersionsTable> {
  // Re-read the page under a row lock (Postgres) so concurrent publishers
  // queue here and each later one sees the version before it; SQLite
  // transactions already run one at a time. The caller's copy may be stale.
  let read = ctx.q.selectFrom("pages").selectAll().where("id", "=", given.id);
  if (ctx.dialect === "pg") read = read.forUpdate();
  const page = await read.executeTakeFirstOrThrow();
  if (!input.forced && input.baseVersionId !== page.live_version_id) {
    throw await staleBase(ctx, page, input.baseVersionId);
  }
  const now = ctx.now();
  const row: VersionsTable = {
    id: newId("version"),
    page_id: page.id,
    number: page.live_number + 1,
    kind: input.kind,
    title: input.title,
    body_sha256: input.bodySha256,
    body_size: input.bodySize,
    note: input.note ?? null,
    author_id: input.authorId,
    token_id: input.tokenId ?? null,
    base_version_id: input.baseVersionId,
    forced: input.forced ? 1 : 0,
    provenance: json.stringify({ ...input.provenance, forced: input.forced }),
    created_at: now,
  };
  // With the lock above these cannot race; the unique (page_id, number) and
  // the conditional update stay as a second line of defence. A failed
  // statement aborts a Postgres transaction, so no lookup follows it.
  try {
    await ctx.q.insertInto("versions").values(row).execute();
  } catch (err) {
    if (isUniqueViolation(err)) throw raced();
    throw err;
  }
  const moved = await ctx.q
    .updateTable("pages")
    .set({
      live_version_id: row.id,
      live_number: row.number,
      title: row.title,
      kind: row.kind,
      updated_at: now,
    })
    .where("id", "=", page.id)
    .where("live_number", "=", page.live_number)
    .executeTakeFirst();
  if (Number(moved.numUpdatedRows) !== 1) throw raced();
  // Same transaction: the render and cover jobs exist exactly when the version does (§4.5, D42).
  await enqueueRender(ctx, row.id);
  await enqueueCover(ctx, row.id);
  return row;
}

function raced(): AwikiError {
  return new AwikiError("conflict", "Another version was published at the same time.", {
    hint: "Pull the live version and publish again.",
    retryable: true,
    details: { reason: "stale_base", base: null, live: null },
  });
}

/** `409 conflict` with `details.base` and `details.live` as in the API contract. */
export async function staleBase(
  ctx: Ctx,
  live: PagesTable,
  baseId: string | null,
): Promise<AwikiError> {
  const [base, current] = await Promise.all([
    baseId ? getVersion(ctx, baseId) : undefined,
    live.live_version_id ? getVersion(ctx, live.live_version_id) : undefined,
  ]);
  return new AwikiError("conflict", "The page changed since your base version.", {
    hint: "Pull the live version, merge, and publish again; or pass --force to overwrite.",
    details: {
      reason: "stale_base",
      base: base && base.page_id === live.id ? { id: base.id, number: base.number } : null,
      live: current
        ? {
            id: current.id,
            number: current.number,
            author: current.author_id,
            created_at: current.created_at,
          }
        : null,
    },
  });
}
