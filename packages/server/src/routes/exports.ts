/** `/pages/:id/pdf` and `/pages/:id/cover` (§14.5, §14.6, D47). */
import { API_PREFIX, AwikiError } from "@awiki/core";
import type { Context, Hono } from "hono";
import type { PagesTable, VersionExportsTable, VersionsTable } from "../db/schema.js";
import { jsonBody } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { loadPage, parseVersionSelector, resolveVersion } from "../http/pages.js";
import { noBrowser } from "../jobs/export.js";
import type { Ctx } from "../store/context.js";
import {
  COVER,
  coverVersion,
  enqueuePdf,
  getExport,
  PAPERS,
  type Paper,
  type PdfOptions,
  pdfKind,
} from "../store/exports.js";
import { readCtx, transaction } from "../store/tx.js";

function invalid(field: string, message: string): AwikiError {
  return new AwikiError("invalid_argument", message, { details: { field, reason: "invalid" } });
}

function pdfOptions(v: VersionsTable, paper: unknown, landscape: unknown): PdfOptions {
  if (paper !== undefined && paper !== null && !PAPERS.includes(paper as Paper))
    throw invalid("paper", `\`paper\` must be ${PAPERS.join(", ")}.`);
  if (landscape !== undefined && landscape !== null && typeof landscape !== "boolean")
    throw invalid("landscape", "`landscape` must be true or false.");
  const chosen = (paper as Paper | undefined) ?? (v.kind === "slides" ? "slide" : "a4");
  // A slide is wide already: the same file, whatever is asked.
  return { paper: chosen, landscape: landscape === true && chosen !== "slide" };
}

/** The file of an export; never as something that could run here. */
export async function sendExport(
  c: Context<AppEnv>,
  deps: AppDeps,
  row: VersionExportsTable,
  disposition: string,
  forever: boolean,
): Promise<Response> {
  const bytes = await deps.blobs.get(row.sha256);
  if (!bytes) {
    throw new AwikiError("unavailable", "This file is missing from the blob store.", {
      hint: "An operator should check the blob store (`awiki server verify`).",
    });
  }
  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": row.mime,
      "Content-Disposition": disposition,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": forever ? "private, max-age=86400" : "no-cache",
      ETag: `"${row.sha256}"`,
      "X-Request-Id": c.get("requestId"),
    },
  });
}

export function exportRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  async function versionOf(c: Context<AppEnv>, ctx: Ctx, raw: string | undefined) {
    const { page } = await loadPage(ctx, c.get("auth").actor, c.req.param("page_id") ?? "", "read");
    const selector = raw === undefined ? undefined : parseVersionSelector(raw);
    return { page, version: await resolveVersion(ctx, page, selector) };
  }

  function pdfJson(
    page: PagesTable,
    v: VersionsTable,
    o: PdfOptions,
    state: "pending" | "ready" | "failed",
    row?: VersionExportsTable,
  ) {
    const query = new URLSearchParams({
      version: String(v.number),
      paper: o.paper,
      ...(o.landscape ? { landscape: "true" } : {}),
    });
    return {
      state,
      version: { id: v.id, number: v.number },
      ...o,
      size: row?.size ?? null,
      url: row ? `${P}/pages/${page.id}/pdf?${query}` : null,
    };
  }

  app.post(`${P}/pages/:page_id/pdf`, async (c) => {
    const body = await jsonBody(c, { optional: true });
    const raw = body.version;
    if (raw !== undefined && raw !== null && typeof raw !== "string")
      throw invalid("version", "`version` must be a string.");
    const { page, version } = await versionOf(c, read(), raw ?? undefined);
    const o = pdfOptions(version, body.paper, body.landscape);
    const ready = await getExport(read(), version.id, pdfKind(o));
    if (ready) return c.json(pdfJson(page, version, o, "ready", ready));
    if (!deps.chromium) throw noBrowser();
    const job = await transaction(deps.db, (tx) => enqueuePdf(tx, version.id, o), deps.clock);
    if (job.state === "failed") return c.json(pdfJson(page, version, o, "failed"));
    return c.json(pdfJson(page, version, o, "pending"), 202);
  });

  app.get(`${P}/pages/:page_id/pdf`, async (c) => {
    const ctx = read();
    const { page, version } = await versionOf(c, ctx, c.req.query("version"));
    const flat = c.req.query("landscape");
    if (flat !== undefined && flat !== "true" && flat !== "false")
      throw invalid("landscape", "`landscape` must be true or false.");
    const o = pdfOptions(version, c.req.query("paper"), flat === "true");
    const row = await getExport(ctx, version.id, pdfKind(o));
    if (!row) {
      throw new AwikiError("not_found", `There is no PDF of ${page.id} v${version.number} yet.`, {
        hint: "Ask for it with `POST /pages/{page_id}/pdf` first.",
        next: [`awiki pdf ${page.id}@${version.number}`],
        details: { reason: "not_made" },
      });
    }
    return sendExport(c, deps, row, `attachment; filename="${page.slug}.pdf"`, true);
  });

  app.get(`${P}/pages/:page_id/cover`, async (c) => {
    const ctx = read();
    const raw = c.req.query("version");
    const { page, version } = await versionOf(c, ctx, raw);
    const v = raw === undefined ? await coverVersion(ctx, page) : version;
    const row = v && (await getExport(ctx, v.id, COVER));
    if (!row) {
      throw new AwikiError("not_found", `${page.id} has no cover.`, {
        details: { reason: "not_made" },
      });
    }
    return sendExport(c, deps, row, "inline", raw !== undefined);
  });
}
