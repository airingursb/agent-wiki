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
import type { Context } from "hono";
import { Hono } from "hono";
import { appOrigin, passKey } from "../config.js";
import { diagrams } from "../diagrams/index.js";
import type { AppDeps } from "../http/env.js";
import { escapeHtml } from "../http/html.js";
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
  c.header(
    "Content-Security-Policy",
    contentCsp(appOrigin(deps.config), deps.config.contentExternal),
  );
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cross-Origin-Resource-Policy", "cross-origin");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), usb=(), payment=()");
}

/** The bridge tag at the start of `<head>` (§8.4), adding a head if there is none. */
export function injectBridge(html: string, parentOrigin: string): string {
  const tag = `<script src="/bridge.js" data-parent-origin="${escapeHtml(parentOrigin)}"></script>`;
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

  app.get("/c/:pass/index.html", async (c) => {
    const ctx = readCtx(deps.db, deps.clock);
    const pass = verifyPass(passKey(deps.config), c.req.param("pass"), ctx.now());
    const version = pass ? await getVersion(ctx, pass.v) : undefined;
    if (!pass || !version || version.page_id !== pass.p) return c.text("Not found", 404);
    const bytes = await deps.blobs.get(version.body_sha256);
    if (!bytes) return c.text("Not found", 404);
    const text = new TextDecoder("utf-8").decode(bytes);
    if (version.kind === "app") {
      // Web app bundles are v0.4 (§14.4): the manifest is not a page.
      return c.text("Not found", 404);
    }
    const html =
      version.kind === "md" ? markdownDocument(text, version.title) : await diagrams.render(text);
    c.header("Content-Type", "text/html; charset=utf-8");
    // The pass names one immutable version (§8.6).
    c.header("Cache-Control", "private, max-age=600, immutable");
    return c.body(injectBridge(html, appOrigin(deps.config)));
  });

  app.notFound((c) => c.text("Not found", 404));
  app.onError((err, c) => {
    console.error(err);
    return c.text("Internal error", 500);
  });
  return app;
}
