/**
 * Small server-rendered pages on the app origin: sign-in, CLI login approval
 * and the reader's error pages. No script, strict CSP. They share one look with
 * the reader's own pages (home.css): a brand line, then a card.
 */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

const STYLE = `
:root{color-scheme:light dark;--fg:#1f2328;--muted:#59636e;--line:#d0d7de;--soft:#eaeef2;--bg:#f6f8fa;--card:#fff;--accent:#0969da;--accent-hover:#0550ae;--btn:#0969da;--btn-hover:#0860ca;--note-bg:#ddf4ff;--note-fg:#0a3069;--err:#b31d28;--err-line:#cf222e;--err-bg:#ffebe9;--warn-bg:#fff8c5;--warn-fg:#4d2d00;--warn-line:#d4a72c}
@media (prefers-color-scheme:dark){:root{--fg:#f0f3f6;--muted:#9198a1;--line:#3d444d;--soft:#262c36;--bg:#0d1117;--card:#151b23;--accent:#4493f8;--accent-hover:#79b8ff;--btn:#1f6feb;--btn-hover:#388bfd;--note-bg:#10243e;--note-fg:#cae8ff;--err:#ff7b72;--err-line:#f85149;--err-bg:#25171c;--warn-bg:#272115;--warn-fg:#f0d98c;--warn-line:#9e6a03}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,"Segoe UI",Inter,system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;gap:28px;padding:56px 16px}
a{color:var(--accent)}a:hover{color:var(--accent-hover)}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;color:var(--fg);text-decoration:none}
.brand:hover{color:var(--fg)}
main{width:100%;max-width:440px;display:flex;flex-direction:column;gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px;display:flex;flex-direction:column;gap:16px;box-shadow:0 1px 3px rgba(31,35,40,.06)}
.card form{display:flex;flex-direction:column;gap:16px}
h1{margin:0;font-size:22px;line-height:1.3}
p{margin:0}
.note,.warn,.err{padding:10px 12px;border-radius:6px;font-size:13px}
.note{background:var(--note-bg);color:var(--note-fg)}
.warn{background:var(--warn-bg);color:var(--warn-fg);border:1px solid var(--warn-line)}
.err{background:var(--err-bg);color:var(--err);border:1px solid var(--err-line)}
.field{display:flex;flex-direction:column;gap:6px;font-weight:600}
.field input,.field select{width:100%;height:38px;padding:0 12px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);font:inherit;font-weight:400}
.field textarea{width:100%;min-height:84px;padding:8px 12px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);font:inherit;font-weight:400;resize:vertical}
.field input[aria-invalid=true]{border-color:var(--err-line)}
.field-err{font-size:12px;font-weight:400;color:var(--err)}
input:focus-visible,select:focus-visible,textarea:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.hint,.muted{font-size:13px;color:var(--muted)}
.btn{height:40px;padding:0 16px;border:1px solid transparent;border-radius:6px;background:var(--btn);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.btn:hover{background:var(--btn-hover)}
.btn-secondary{background:var(--card);color:var(--fg);border-color:var(--line)}
.btn-secondary:hover{background:var(--soft)}
.actions{display:flex;gap:8px}.actions .btn{flex:1}
code{font-family:ui-monospace,Menlo,monospace;font-size:12px;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:1px 5px;overflow-wrap:anywhere}
.code{font:600 28px/1.2 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-align:center;padding:14px;border:1px dashed var(--line);border-radius:8px;background:var(--bg)}
fieldset{margin:0;padding:8px 14px 10px;border:1px solid var(--line);border-radius:8px;display:flex;flex-wrap:wrap;gap:0 18px}
legend{padding:0 4px;font-weight:600}
.check{display:flex;align-items:center;gap:6px;min-height:36px}
.check input{width:16px;height:16px;margin:0}
`
  .replace(/\n/g, "")
  .trim();

const LOGO =
  '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="color:var(--accent)"><path d="M4 4h10l6 6v10H4z"/><path d="M14 4v6h6M8 14h8M8 17h5"/></svg>';

export interface HtmlPageOptions {
  /** Markup shown under the card, such as a hint for agents. Must be escaped. */
  after?: string;
}

/**
 * A plain HTML page: `body` goes inside the card. `title` is escaped here;
 * anything in `body` or `after` that users typed must already be escaped.
 */
export function htmlPage(
  c: Context,
  title: string,
  body: string,
  status: ContentfulStatusCode = 200,
  options: HtmlPageOptions = {},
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
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)} · agent-wiki</title><style>${STYLE}</style></head><body><a class="brand" href="/">${LOGO}agent-wiki</a><main><div class="card">${body}</div>${options.after ?? ""}</main></body></html>`,
    status,
  );
}
