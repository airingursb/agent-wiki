/** PDFs, covers and pictures of comments made from versions (0018, §14.5, §14.6, §11.4, D47, D48). */
import type { PagesTable, VersionExportsTable, VersionsTable } from "../db/schema.js";
import type { Ctx } from "./context.js";
import { type Enqueued, enqueueJob, retryFailedJob } from "./jobs.js";

export const PAPERS = ["a4", "letter", "slide"] as const;
export type Paper = (typeof PAPERS)[number];

export interface PdfOptions {
  paper: Paper;
  landscape: boolean;
}

export const PDF_JOB = "pdf";
export const COVER_JOB = "cover";
export const COVER = "cover";
export const CROP_JOB = "crop";
export const cropKind = (commentId: string) => `crop:${commentId}`;
/** A PDF that failed is tried again when someone asks after this long. */
const RETRY_AFTER_MS = 10 * 60_000;

export const pdfKind = (o: PdfOptions) => `pdf:${o.paper}${o.landscape ? ":landscape" : ""}`;

export interface PdfPayload extends PdfOptions {
  version_id: string;
}

export async function enqueuePdf(ctx: Ctx, versionId: string, o: PdfOptions): Promise<Enqueued> {
  const key = `${pdfKind(o)}:${versionId}`;
  await retryFailedJob(ctx, key, RETRY_AFTER_MS);
  return enqueueJob(ctx, {
    type: PDF_JOB,
    key,
    payload: { version_id: versionId, ...o } satisfies PdfPayload,
  });
}

/** `commentId` is a thread's root. */
export async function enqueueCrop(ctx: Ctx, commentId: string): Promise<Enqueued> {
  const key = cropKind(commentId);
  await retryFailedJob(ctx, key, RETRY_AFTER_MS);
  return enqueueJob(ctx, { type: CROP_JOB, key, payload: { comment_id: commentId } });
}

/** In the publish transaction, like the render job. */
export function enqueueCover(ctx: Ctx, versionId: string): Promise<Enqueued> {
  return enqueueJob(ctx, {
    type: COVER_JOB,
    key: `${COVER_JOB}:${versionId}`,
    payload: { version_id: versionId },
  });
}

export function getExport(
  ctx: Ctx,
  versionId: string,
  kind: string,
): Promise<VersionExportsTable | undefined> {
  return ctx.q
    .selectFrom("version_exports")
    .selectAll()
    .where("version_id", "=", versionId)
    .where("kind", "=", kind)
    .executeTakeFirst();
}

/** Call after `recordBlob`. A second attempt at the same export changes nothing. */
export async function insertExport(
  ctx: Ctx,
  row: Omit<VersionExportsTable, "created_at">,
): Promise<void> {
  await ctx.q
    .insertInto("version_exports")
    .values({ ...row, created_at: ctx.now() })
    .onConflict((oc) => oc.columns(["version_id", "kind"]).doNothing())
    .execute();
}

/** The newest version of the page that has a cover. */
export function coverVersion(
  ctx: Ctx,
  page: Pick<PagesTable, "id">,
): Promise<Pick<VersionsTable, "id" | "number"> | undefined> {
  return ctx.q
    .selectFrom("version_exports as e")
    .innerJoin("versions as v", "v.id", "e.version_id")
    .select(["v.id", "v.number"])
    .where("v.page_id", "=", page.id)
    .where("e.kind", "=", COVER)
    .orderBy("v.number", "desc")
    .limit(1)
    .executeTakeFirst();
}
