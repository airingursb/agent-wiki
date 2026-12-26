/**
 * The content origin (§4.2, §8.3): serves page bodies named by a pass, with
 * the security headers of §16.2. A separate Hono app on its own listener
 * (`awiki server` starts both, #30).
 *
 * - No sessions and no cookies: nothing here reads or sets one. The pass in
 *   the path is the only credential, and issuing it was the permission check.
 * - Every pass problem (malformed, tampered, other key, expired, unknown
 *   version) is the same 404, so the response is no oracle for pass contents.
 * - Pages run in an opaque-origin sandbox in the shell (§8.3); these headers
 *   are the second wall: CSP, `frame-ancestors` pinned to the app origin,
 *   `form-action 'none'`, nosniff.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  type AppManifest,
  isId,
  readAppManifest,
  relativeAppUrls,
  relativeAssetUrls,
} from "@awiki/core";
import type { Context } from "hono";
import { Hono } from "hono";
import { appOrigin, passKey } from "../config.js";
import type { VersionsTable } from "../db/schema.js";
import { diagrams } from "../diagrams/index.js";
import type { AppDeps } from "../http/env.js";
import { escapeHtml } from "../http/html.js";
import { getVersionAsset } from "../store/assets.js";
import type { Ctx } from "../store/context.js";
import { readCtx } from "../store/tx.js";
import { getVersion } from "../store/versions.js";
import { verifyPass } from "./pass.js";

/** `packages/reader/dist/bridge.js`, from both `src/content` and `dist/content`. */
const DEFAULT_BRIDGE = fileURLToPath(new URL("../../../reader/dist/bridge.js", import.meta.url));

export const readBridge = (path?: string): Promise<Buffer | null> =>
  readFile(path ?? DEFAULT_BRIDGE).catch(() => null);

/** CSP for author content (§16.2); `none` drops the `https:` sources (D9). */
export function contentCsp(appOriginValue: string, external: "https" | "none" = "https"): string {
  const ext = external === "https" ? " https:" : "";
  return [
    `default-src 'self' data: blob:${ext}`,
    `script-src 'self' 'unsafe-inline' 'unsafe-eval'${ext}`,
    `style-src 'self' 'unsafe-inline'${ext}`,
    `img-src 'self' data: blob:${ext}`,
    `frame-ancestors ${appOriginValue}`,
    "form-action 'none'",
    "base-uri 'self'",
  ].join("; ");
}

function securityHeaders(c: Context, deps: AppDeps): void {
  // A route may have set a stricter one (assets).
  if (!c.res.headers.has("Content-Security-Policy")) {
    c.header(
      "Content-Security-Policy",
      contentCsp(appOrigin(deps.config), deps.config.contentExternal),
    );
  }
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cross-Origin-Resource-Policy", "cross-origin");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), usb=(), payment=()");
}

/** The bridge tag at the start of `<head>` (§8.4), adding a head if there is none. */
export function injectBridge(html: string, parentOrigin: string, before = ""): string {
  const tag = `${before}<script src="/bridge.js" data-parent-origin="${escapeHtml(parentOrigin)}"></script>`;
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head)
    return (
      html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length)
    );
  const root = /<html(?:\s[^>]*)?>/i.exec(html);
  if (root)
    return `${html.slice(0, root.index + root[0].length)}<head>${tag}</head>${html.slice(root.index + root[0].length)}`;
  return tag + html;
}

/**
 * Markdown pages: core has no Markdown → HTML renderer yet, so the source is
 * shown escaped in a `<pre>`. The reader still gets headings from the bridge
 * only for HTML; a real renderer is a follow-up.
 */
export function markdownDocument(source: string, title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font:15px/1.6 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;font:inherit}</style></head><body><pre class="awiki-md">${escapeHtml(source)}</pre></body></html>`;
}

/** The whole file, or the one byte range asked for: Safari plays video only that way. */
function sendRange(c: Context, bytes: Uint8Array): Response {
  const body = bytes as Uint8Array<ArrayBuffer>;
  c.header("Accept-Ranges", "bytes");
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(c.req.header("Range") ?? "");
  if (!m || (m[1] === "" && m[2] === "")) return c.body(body);
  const size = body.length;
  // `bytes=-500` means the last 500.
  const start = m[1] === "" ? Math.max(0, size - Number(m[2])) : Number(m[1]);
  const end = m[1] === "" || m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start > end || start >= size) {
    c.header("Content-Range", `bytes */${size}`);
    return c.body(null, 416);
  }
  c.header("Content-Range", `bytes ${start}-${end}/${size}`);
  return c.body(body.subarray(start, end + 1), 206);
}

const withCharset = (mime: string) =>
  /^text\/|^application\/(?:json|manifest\+json|xml)$|^image\/svg/.test(mime)
    ? `${mime}; charset=utf-8`
    : mime;

/** A person or a frame going to an address, not a script or an image asking for a file. */
const wantsPage = (c: Context) => (c.req.header("Accept") ?? "").includes("text/html");

export function createContentApp(deps: AppDeps): Hono {
  const app = new Hono();
  let bridge: Promise<Buffer | null> | undefined;

  app.use(async (c, next) => {
    await next();
    securityHeaders(c, deps);
  });

  app.get("/bridge.js", async (c) => {
    bridge ??= readBridge(deps.config.bridgePath);
    const bytes = await bridge;
    if (!bytes) return c.text("Not found", 404);
    c.header("Content-Type", "text/javascript; charset=utf-8");
    c.header("Cache-Control", "public, max-age=300");
    return c.body(new Uint8Array(bytes));
  });

  /** The version a pass names, or undefined for every kind of bad pass. */
  async function passed(ctx: Ctx, raw: string) {
    const pass = verifyPass(passKey(deps.config), raw, ctx.now());
    const version = pass ? await getVersion(ctx, pass.v) : undefined;
    return pass && version?.page_id === pass.p ? version : undefined;
  }

  app.get("/c/:pass/index.html", async (c) => {
    const ctx = readCtx(deps.db, deps.clock);
    const version = await passed(ctx, c.req.param("pass"));
    if (!version) return c.text("Not found", 404);
    if (version.kind === "app") return appFile(c, version);
    const bytes = await deps.blobs.get(version.body_sha256);
    if (!bytes) return c.text("Not found", 404);
    const text = new TextDecoder("utf-8").decode(bytes);
    const html =
      version.kind === "md"
        ? markdownDocument(text, version.title)
        : relativeAssetUrls(await diagrams.render(text));
    c.header("Content-Type", "text/html; charset=utf-8");
    // The pass names one immutable version (§8.6).
    c.header("Cache-Control", "private, max-age=600, immutable");
    return c.body(injectBridge(html, appOrigin(deps.config)));
  });

  // Assets this version uses, as recorded when it was published (§14.1, D44).
  app.get("/c/:pass/assets/:asset_id", async (c) => {
    const ctx = readCtx(deps.db, deps.clock);
    const version = await passed(ctx, c.req.param("pass"));
    if (version?.kind === "app") return appFile(c, version);
    const id = c.req.param("asset_id");
    const asset =
      version && isId("asset", id) ? await getVersionAsset(ctx, version.id, id) : undefined;
    const bytes = asset && (await deps.blobs.get(asset.sha256));
    if (!asset || !bytes) return c.text("Not found", 404);
    c.header("Content-Type", asset.mime);
    c.header("Cache-Control", "private, max-age=600, immutable");
    // Opened on its own, an SVG is a document: no scripts, no network.
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    // The page runs with an opaque origin, so its own `fetch`, fonts and canvas need this. The
    // pass in the address is what gives access.
    c.header("Access-Control-Allow-Origin", "*");
    return sendRange(c, bytes);
  });

  /** Manifests read lately: an app asks for many files, and a manifest never changes. */
  const manifests = new Map<string, AppManifest>();
  async function manifestOf(sha256: string): Promise<AppManifest | null> {
    let m = manifests.get(sha256);
    if (!m) {
      const stored = await deps.blobs.get(sha256);
      if (!stored) return null;
      m = readAppManifest(new TextDecoder().decode(stored));
    }
    manifests.delete(sha256);
    manifests.set(sha256, m);
    if (manifests.size > 20) manifests.delete(manifests.keys().next().value as string);
    return m;
  }

  /** One file of a web app page (§14.4), or its entry for `/c/<pass>/`. */
  async function appFile(c: Context, version: VersionsTable): Promise<Response> {
    const manifest = await manifestOf(version.body_sha256);
    if (!manifest) return c.text("Not found", 404);
    // `/c/<pass>/<path>`; the pass has no slash in it.
    const [, , , ...names] = c.req.path.split("/");
    let path: string;
    try {
      path = names.map(decodeURIComponent).join("/");
    } catch {
      return c.text("Not found", 404);
    }
    c.header("Cache-Control", "private, max-age=600, immutable");
    // Module scripts and fonts load with CORS, and a sandboxed page's origin is `null`.
    c.header("Access-Control-Allow-Origin", "*");
    const entryUrl = `/c/${c.req.param("pass")}/${manifest.entry.split("/").map(encodeURIComponent).join("/")}`;
    if (path === "") return c.redirect(entryUrl);
    let file = manifest.files[path];
    let base: string | null = null;
    if (!file && manifest.spa && wantsPage(c)) {
      path = manifest.entry;
      file = manifest.files[path];
      // The browser is at another address than the entry's: its relative links start here.
      base = entryUrl;
    }
    const bytes = file && (await deps.blobs.get(file.sha256));
    if (!file || !bytes) return c.text("Not found", 404);
    if (file.mime !== "text/html" && file.mime !== "text/css") {
      c.header("Content-Type", withCharset(file.mime));
      return sendRange(c, bytes);
    }
    c.header("Content-Type", withCharset(file.mime));
    return c.body(appText(new TextDecoder().decode(bytes), path, file.mime, manifest, base));
  }

  function appText(
    text: string,
    path: string,
    mime: string,
    manifest: AppManifest,
    base: string | null,
  ): string {
    if (mime === "text/css") return relativeAppUrls(text, "css", path, manifest.files);
    const html = relativeAppUrls(text, "html", path, manifest.files);
    const head = base && !/<base\b/i.test(html) ? `<base href="${escapeHtml(base)}">` : "";
    return injectBridge(html, appOrigin(deps.config), head);
  }

  app.get("/c/:pass/*", async (c) => {
    const version = await passed(readCtx(deps.db, deps.clock), c.req.param("pass"));
    return version?.kind === "app" ? appFile(c, version) : c.text("Not found", 404);
  });

  app.notFound((c) => c.text("Not found", 404));
  app.onError((err, c) => {
    console.error(err);
    return c.text("Internal error", 500);
  });
  return app;
}
