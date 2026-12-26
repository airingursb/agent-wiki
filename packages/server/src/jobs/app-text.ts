/** What a web app shows, as a rendition (§13.1, §14.7): its document once it has loaded. */
import { type Rendition, renderPage } from "@awiki/core";
import type { Chromium, PageFetch } from "../browser/chromium.js";
import { withVersion } from "../browser/index.js";
import type { VersionsTable } from "../db/schema.js";
import type { AppDeps } from "../http/env.js";

/** As for a page body (D18). */
const MAX_CHARS = 10 * 1024 * 1024;

export async function appText(
  chromium: Chromium,
  deps: AppDeps,
  fetch: PageFetch,
  v: VersionsTable,
  signal: AbortSignal,
): Promise<Rendition> {
  const html = await withVersion(chromium, deps, fetch, v, { signal }, (page) =>
    // Scripts say nothing to a reader, and a JSON block in one is data the app loaded, not showed.
    page.evaluate(
      `(() => { const d = document.documentElement.cloneNode(true); for (const s of d.querySelectorAll("script,style,link,noscript")) s.remove(); return d.outerHTML.slice(0, ${MAX_CHARS}); })()`,
    ),
  );
  const r = renderPage("html", String(html));
  return {
    ...r,
    // Every app loads scripts; that one says nothing about this text, which is what they drew.
    checks: r.checks.filter((c) => c.code !== "script_generated"),
  };
}
