/**
 * The markup of the reader's not-found page for someone who may ask for access
 * (§12.9, §12.10, D38). It must read the same whether or not the page exists,
 * so it takes nothing but the address the visitor typed.
 */
import { escapeHtml } from "./html.js";
import { MAX_MESSAGE } from "./sharing-args.js";

export interface RequestFormState {
  scope?: "read" | "edit";
  message?: string;
  error?: string;
}

export function requestAccessHtml(ref: string, pageId: string, s: RequestFormState = {}): string {
  const error = s.error ? `<p class="err" role="alert">${escapeHtml(s.error)}</p>` : "";
  const option = (value: "read" | "edit", label: string) =>
    `<option value="${value}"${(s.scope ?? "read") === value ? " selected" : ""}>${label}</option>`;
  return [
    "<h1>Page not found</h1>",
    "<p>There is no page here that you can read. If there should be, ask the people who manage it for access.</p>",
    error,
    `<form method="post" action="/p/${escapeHtml(pageId)}/request-access">`,
    `<input type="hidden" name="ref" value="${escapeHtml(ref)}">`,
    `<div class="field"><label for="scope">I need to</label><select id="scope" name="scope">${option("read", "Read it")}${option("edit", "Edit it")}</select></div>`,
    `<div class="field"><label for="message">Message (optional)</label><textarea id="message" name="message" maxlength="${MAX_MESSAGE}" placeholder="Why you need it">${escapeHtml(s.message ?? "")}</textarea></div>`,
    '<button type="submit" class="btn">Ask for access</button></form>',
    '<p><a href="/">Go to your pages</a></p>',
  ].join("");
}

export function requestSentHtml(ref: string): string {
  return [
    "<h1>Request sent</h1>",
    "<p>If this page exists, the people who manage it will see your request. Once someone approves it, the page opens here.</p>",
    '<p class="muted">You won\'t be told if the request is turned down.</p>',
    `<p><a href="/p/${escapeHtml(ref)}?asked=1">Check again</a> · <a href="/">Go to your pages</a></p>`,
  ].join("");
}
