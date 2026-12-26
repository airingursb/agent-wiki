/**
 * The `pdf` and `cover` jobs (§14.5, §14.6, D47): what the headless browser
 * makes of a version, stored once. Like the render job, errors name no page,
 * title or text (hard rule 9).
 */
import { type Anchor, AwikiError, isId, parseAnchor } from "@awiki/core";
import type { Chromium, LoadedPage, PageFetch } from "../browser/chromium.js";
import { withVersion } from "../browser/index.js";
import { type Box, cropClip, locateScript } from "../browser/locate.js";
import type { VersionsTable } from "../db/schema.js";
import type { AppDeps } from "../http/env.js";
import { isRaster } from "../http/sniff.js";
import { getVersionAsset } from "../store/assets.js";
import { recordBlob } from "../store/blobs.js";
import { getComment } from "../store/comments.js";
import { type Ctx, json } from "../store/context.js";
import {
  COVER,
  cropKind,
  getExport,
  insertExport,
  PAPERS,
  type Paper,
  type PdfOptions,
  type PdfPayload,
  pdfKind,
} from "../store/exports.js";
import { getPage } from "../store/pages.js";
import { readCtx, transaction } from "../store/tx.js";
import { getVersion } from "../store/versions.js";
import type { JobHandler } from "./worker.js";

export interface ExportDeps {
  deps: AppDeps;
  chromium: Chromium | null;
  fetch: PageFetch;
}

const COVER_SIZE = { width: 1200, height: 630 };
/** Inches, portrait; slides are wider than tall already. */
const PAPER: Record<Paper, { width: number; height: number; margin: number }> = {
  a4: { width: 210 / 25.4, height: 297 / 25.4, margin: 0.4 },
  letter: { width: 8.5, height: 11, margin: 0.4 },
  slide: { width: 13.333, height: 7.5, margin: 0 },
};
/** A PDF larger than this is refused rather than kept. */
const MAX_PDF_BYTES = 100 * 1024 * 1024;

export function paperSize(o: PdfOptions): { width: number; height: number; margin: number } {
  const p = PAPER[o.paper];
  return o.landscape && p.width < p.height ? { ...p, width: p.height, height: p.width } : p;
}

/** One slide per page, whatever height the deck gives its slides on screen; notes are not printed. */
function deckStyle(height: number): string {
  return `@media print {
html, body { margin: 0 !important; }
section.slide { box-sizing: border-box !important; display: block; min-height: 0 !important;
  height: ${height}in !important; margin: 0 !important; break-after: page; break-inside: avoid; }
section.slide:last-of-type { break-after: auto; }
section.slide aside.notes { display: none !important; }
}`;
}

async function printPdf(
  page: LoadedPage,
  kind: VersionsTable["kind"],
  o: PdfOptions,
): Promise<Buffer> {
  const { width, height, margin } = paperSize(o);
  if (kind === "slides") {
    // A hair less than the page, so rounding never adds an empty one.
    const css = deckStyle(Math.floor((height - 2 * margin) * 100 - 1) / 100);
    await page.evaluate(
      `(() => { const s = document.createElement("style"); s.textContent = ${JSON.stringify(css)}; document.head.append(s); })()`,
    );
  }
  const { data } = await page.send("Page.printToPDF", {
    printBackground: true,
    preferCSSPageSize: true,
    generateTaggedPDF: true,
    generateDocumentOutline: true,
    paperWidth: width,
    paperHeight: height,
    marginTop: margin,
    marginBottom: margin,
    marginLeft: margin,
    marginRight: margin,
  });
  const pdf = Buffer.from(data as string, "base64");
  if (pdf.length > MAX_PDF_BYTES) throw new Error("the PDF is too large");
  return pdf;
}

async function store(
  deps: AppDeps,
  signal: AbortSignal,
  row: { version_id: string; kind: string; mime: string },
  bytes: Uint8Array,
): Promise<void> {
  signal.throwIfAborted();
  const { sha256, size } = await deps.blobs.put(bytes);
  signal.throwIfAborted();
  await transaction(
    deps.db,
    async (tx) => {
      // Purged with its page meanwhile: there is nothing to attach it to.
      if (!(await getVersion(tx, row.version_id))) return;
      await recordBlob(tx, sha256, size);
      await insertExport(tx, { ...row, sha256, size });
      signal.throwIfAborted();
    },
    deps.clock,
  );
}

export function pdfHandler(o: ExportDeps & { chromium: Chromium }): JobHandler {
  return {
    timeoutMs: 45_000,
    maxAttempts: 2,
    backoffMs: () => 2000,
    async run(payload, job) {
      const p = payload as Partial<PdfPayload> | null;
      if (!p || typeof p.version_id !== "string" || !PAPERS.includes(p.paper as Paper))
        throw new Error("pdf payload needs version_id and paper");
      const options = { paper: p.paper as Paper, landscape: p.landscape === true };
      const ctx = readCtx(o.deps.db, o.deps.clock);
      const kind = pdfKind(options);
      if (await getExport(ctx, p.version_id, kind)) return;
      const v = await getVersion(ctx, p.version_id);
      if (!v) return;
      const size = paperSize(options);
      const pdf = await withVersion(
        o.chromium,
        o.deps,
        o.fetch,
        v,
        {
          signal: job.signal,
          media: "print",
          // 96 CSS pixels to the inch: pages that measure themselves see the paper's width.
          width: Math.round((size.width - 2 * size.margin) * 96),
          height: Math.round((size.height - 2 * size.margin) * 96),
        },
        (page) => printPdf(page, v.kind, options),
      );
      const row = { version_id: v.id, kind, mime: "application/pdf" };
      await store(o.deps, job.signal, row, pdf);
    },
  };
}

/** The asset a page names as its picture: `<meta property="og:image" content="/assets/ast_…">`. */
export function ownCover(html: string): string | null {
  for (const [tag] of html.matchAll(/<meta\b[^>]{0,2000}>/gi)) {
    if (!/\bproperty\s*=\s*["']?og:image["'\s/>]/i.test(tag)) continue;
    const id = /\bcontent\s*=\s*["']?\/?assets\/([a-z0-9_]+)["'\s/>]/i.exec(tag)?.[1];
    if (id && isId("asset", id)) return id;
  }
  return null;
}

async function namedCover(ctx: Ctx, deps: AppDeps, v: VersionsTable) {
  if (v.kind !== "html" && v.kind !== "slides") return undefined;
  const body = await deps.blobs.get(v.body_sha256);
  const id = body && ownCover(new TextDecoder().decode(body));
  const asset = id ? await getVersionAsset(ctx, v.id, id) : undefined;
  return asset && isRaster(asset.mime) ? asset : undefined;
}

export function coverHandler(o: ExportDeps): JobHandler {
  return {
    timeoutMs: 45_000,
    maxAttempts: 2,
    async run(payload, job) {
      const id = (payload as { version_id?: unknown } | null)?.version_id;
      if (typeof id !== "string") throw new Error("cover payload needs version_id");
      const { deps } = o;
      const ctx = readCtx(deps.db, deps.clock);
      const v = await getVersion(ctx, id);
      if (!v || (await getExport(ctx, id, COVER))) return;
      const page = await getPage(ctx, v.page_id);
      // Published again meanwhile, or deleted: nobody would see it.
      if (page?.live_version_id !== v.id || page.deleted_at !== null) return;
      const named = await namedCover(ctx, deps, v);
      if (named) {
        await transaction(
          deps.db,
          (tx) =>
            insertExport(tx, {
              version_id: v.id,
              kind: COVER,
              sha256: named.sha256,
              size: named.size,
              mime: named.mime,
            }),
          deps.clock,
        );
        return;
      }
      if (!o.chromium) return;
      const jpeg = await withVersion(
        o.chromium,
        deps,
        o.fetch,
        v,
        { signal: job.signal, ...COVER_SIZE },
        async (p) => {
          const { data } = await p.send("Page.captureScreenshot", {
            format: "jpeg",
            quality: 80,
            clip: { x: 0, y: 0, ...COVER_SIZE, scale: 1 },
          });
          return Buffer.from(data as string, "base64");
        },
      );
      await store(deps, job.signal, { version_id: v.id, kind: COVER, mime: "image/jpeg" }, jpeg);
    },
  };
}

/** Threads whose anchor is something to see: an element, an image, a slide. */
export function croppable(anchorJson: string | null): Anchor | null {
  const a = anchorJson === null ? null : parseAnchor(json.parse(anchorJson));
  return a && a.type !== "page" && a.type !== "text" ? a : null;
}

export function cropHandler(o: ExportDeps & { chromium: Chromium }): JobHandler {
  return {
    timeoutMs: 45_000,
    maxAttempts: 2,
    backoffMs: () => 2000,
    async run(payload, job) {
      const id = (payload as { comment_id?: unknown } | null)?.comment_id;
      if (typeof id !== "string") throw new Error("crop payload needs comment_id");
      const { deps } = o;
      const ctx = readCtx(deps.db, deps.clock);
      const comment = await getComment(ctx, id);
      // A deleted comment can still head a thread with replies.
      const anchor = comment ? croppable(comment.anchor) : null;
      if (!anchor || !comment?.anchor_version_id) return;
      const v = await getVersion(ctx, comment.anchor_version_id);
      if (!v || (await getExport(ctx, v.id, cropKind(id)))) return;
      const png = await withVersion(
        o.chromium,
        deps,
        o.fetch,
        v,
        { signal: job.signal, width: 1200, height: 900 },
        async (page) => {
          const box = (await page.evaluate(locateScript(anchor))) as Box | null;
          if (!box) throw new Error("the anchor is not on the page");
          const { data } = await page.send("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: true,
            clip: cropClip(box),
          });
          return Buffer.from(data as string, "base64");
        },
      );
      const row = { version_id: v.id, kind: cropKind(id), mime: "image/png" };
      await store(deps, job.signal, row, png);
    },
  };
}

/** `503`: PDFs need a browser on the server. */
export function noBrowser(what = "PDFs"): AwikiError {
  return new AwikiError("unavailable", `This server can't make ${what}: it has no Chromium.`, {
    hint: "Ask its operator to install Chromium (§14.7).",
    retryable: false,
    details: { dependency: "chromium" },
  });
}
