/**
 * The `render` job (§4.5, §13.1, D42): stores the Markdown rendition of a new
 * version, so reads don't render it again. Until it has run, reads compute the
 * rendition themselves (`rendition.ts`), so a slow or failed job only costs time.
 *
 * Idempotent: a version that already has a renditions row is left alone, and
 * the row is inserted with "do nothing on conflict", so two attempts racing
 * each other write one row. Blobs are content-addressed: the same rendition
 * is the same bytes.
 *
 * Abortable: the signal is checked before every write (blob puts and the
 * transaction) and again inside the transaction before the row, so an
 * attempt aborted before it commits leaves no row (at most blob bytes that
 * no row refers to yet; a later attempt puts the same bytes).
 *
 * Errors name no page, title or text (hard rule 9); the job key carries the
 * version id.
 */
import type { BlobStore } from "../blobs/index.js";
import type { Db } from "../db/connect.js";
import { computeRendition, RENDERER } from "../rendition.js";
import { recordBlob } from "../store/blobs.js";
import { json } from "../store/context.js";
import type { RenderPayload } from "../store/render-jobs.js";
import { getRenditionRow, insertRendition } from "../store/renditions.js";
import { type Clock, readCtx, transaction } from "../store/tx.js";
import { getVersion } from "../store/versions.js";
import type { JobHandler } from "./worker.js";

// Scheduling lives in the store, so `appendVersion` needs nothing from jobs/.
export { enqueueRender, RENDER_JOB, type RenderPayload, renderKey } from "../store/render-jobs.js";

export interface RenderDeps {
  db: Db;
  blobs: BlobStore;
  clock?: Clock;
}

/** What one run did: `stored` wrote the row, `exists` found one, `gone` found no version. */
export type RenderResult = "stored" | "exists" | "gone";

function stopIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error("render aborted");
}

/** Renders one version and stores the result, unless it is stored already. */
export async function renderVersion(
  deps: RenderDeps,
  versionId: string,
  signal: AbortSignal,
): Promise<RenderResult> {
  stopIfAborted(signal);
  const ctx = readCtx(deps.db, deps.clock);
  if (await getRenditionRow(ctx, versionId)) return "exists";
  const v = await getVersion(ctx, versionId);
  // Purged with its page: nothing to render, and nothing to retry.
  if (!v) return "gone";
  stopIfAborted(signal);
  const r = await computeRendition(deps.blobs, v);
  const text = new TextEncoder();
  const markdown = text.encode(r.markdown);
  const data = text.encode(json.stringify(r.data));

  stopIfAborted(signal);
  const md = await deps.blobs.put(markdown);
  stopIfAborted(signal);
  const dt = await deps.blobs.put(data);
  stopIfAborted(signal);
  const wrote = await transaction(
    deps.db,
    async (tx) => {
      await recordBlob(tx, md.sha256, md.size);
      await recordBlob(tx, dt.sha256, dt.size);
      // Aborted while the transaction ran: throwing rolls it back, so nothing commits.
      stopIfAborted(signal);
      return insertRendition(tx, {
        version_id: v.id,
        renderer: RENDERER,
        title: r.title,
        markdown_sha256: md.sha256,
        data_sha256: dt.sha256,
        checks: json.stringify(r.checks),
        created_at: tx.now(),
      });
    },
    deps.clock,
  );
  return wrote ? "stored" : "exists";
}

function parsePayload(payload: unknown): RenderPayload {
  const p = payload as Partial<RenderPayload> | null;
  if (!p || typeof p.version_id !== "string" || p.version_id === "") {
    throw new Error("render payload needs version_id");
  }
  return { version_id: p.version_id };
}

export function renderHandler(deps: RenderDeps): JobHandler {
  return {
    // Rendering a 10 MiB body takes well under a second; a minute is generous.
    timeoutMs: 60_000,
    async run(payload, job) {
      await renderVersion(deps, parsePayload(payload).version_id, job.signal);
    },
  };
}
