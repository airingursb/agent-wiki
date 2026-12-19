/** Small server-rendered pages on the app origin: no script, strict CSP. */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}code,.code{font:600 1.4rem ui-monospace,monospace;letter-spacing:.1em}fieldset{border:1px solid #ccc;border-radius:6px;margin:1rem 0}label{display:block;margin:.25rem 0}input[type=text],input[type=password],select{width:100%;padding:.4rem;box-sizing:border-box}button{padding:.5rem 1rem;margin-right:.5rem}.muted{color:#666;font-size:.9rem}.err{color:#a00}";

/** A plain HTML page; `title` and anything in `body` from users must already be escaped. */
export function htmlPage(
  c: Context,
  title: string,
  body: string,
  status: ContentfulStatusCode = 200,
) {
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  c.header("X-Frame-Options", "DENY");
  // Not no-referrer: under it browsers send `Origin: null` on same-origin form
  // posts, and the forms' origin check would refuse every real submission.
  c.header("Referrer-Policy", "same-origin");
  c.header("Cache-Control", "no-store");
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)} · agent-wiki</title><style>${STYLE}</style></head><body>${body}</body></html>`,
    status,
  );
}
