import type { Context } from "hono";
import { escapeHtml } from "./html.js";

/**
 * The HTML document around a Preact entry served from the app origin (the
 * reader shell, the home page). Page data goes in as JSON, never as markup.
 */
export interface AppPageAssets {
  js: string;
  css: string[];
}

/**
 * Embeds JSON in a `<script type="application/json">`: `<`, `>` and `&` are
 * escaped so no value can close the element or start a comment, and U+2028/9
 * for old parsers.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Strict CSP and framing headers; `frameSrc` only for pages that embed content. */
export function setAppPageHeaders(c: Context, opts: { frameSrc?: string } = {}): void {
  c.header(
    "Content-Security-Policy",
    [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      ...(opts.frameSrc ? [`frame-src ${opts.frameSrc}`] : []),
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join("; "),
  );
  c.header("X-Frame-Options", "DENY");
  // Not no-referrer: under it browsers send `Origin: null` on same-origin form
  // posts, and the forms' origin check would refuse every real submission.
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "no-store");
}

export function appPageHtml(o: {
  /** Already escaped. */
  title: string;
  assets: AppPageAssets;
  inputId: string;
  input: unknown;
  /** Already escaped extra `<head>` markup. */
  head?: string;
}): string {
  const css = o.assets.css
    .map((f) => `<link rel="stylesheet" href="/_shell/${escapeHtml(f)}">`)
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${o.title} · agent-wiki</title>${o.head ?? ""}${css}<script type="module" src="/_shell/${escapeHtml(o.assets.js)}"></script></head><body><div id="awiki-root"></div><script type="application/json" id="${escapeHtml(o.inputId)}">${scriptJson(o.input)}</script></body></html>`;
}
