/** Opens a version as readers see it, in the server's browser (§14.7, D47). */

import { contentOrigin, passKey } from "../config.js";
import { createContentApp } from "../content/app.js";
import { signPass } from "../content/pass.js";
import type { VersionsTable } from "../db/schema.js";
import type { AppDeps } from "../http/env.js";
import type { Chromium, LoadedPage, OpenOptions, PageFetch } from "./chromium.js";
import { publicFetch } from "./public-fetch.js";

export { Chromium, findChromium } from "./chromium.js";

const PASS_MS = 5 * 60_000;

/**
 * What a page may load while the server has it open: the content origin, from
 * the app that serves it to readers, and `https:` addresses on the public
 * internet unless the deployment turned them off.
 */
export function pageFetch(deps: AppDeps): PageFetch {
  const content = createContentApp(deps);
  const origin = contentOrigin(deps.config);
  return async (req, signal) => {
    if (req.method !== "GET" && req.method !== "HEAD") return null;
    const url = new URL(req.url);
    if (url.origin === origin) {
      const res = await content.request(url.pathname + url.search, {
        method: req.method,
        headers: req.headers,
      });
      const headers = [...res.headers].map(([name, value]): [string, string] => [
        name,
        // Readers get the page in a sandboxed frame; here it is the whole document.
        name.toLowerCase() === "content-security-policy" && !/\bsandbox\b/.test(value)
          ? `${value}; sandbox allow-scripts`
          : value,
      ]);
      return { status: res.status, headers, body: new Uint8Array(await res.arrayBuffer()) };
    }
    if (url.protocol !== "https:" || deps.config.contentExternal === "none") return null;
    const { accept, referer, origin: from } = lower(req.headers);
    return publicFetch(req.url, {
      signal,
      headers: {
        "user-agent": "Mozilla/5.0 (awiki)",
        ...(accept ? { accept } : {}),
        ...(referer ? { referer } : {}),
        ...(from ? { origin: from } : {}),
      },
    });
  };
}

const lower = (h: Record<string, string>): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

export function withVersion<T>(
  chromium: Chromium,
  deps: AppDeps,
  fetch: PageFetch,
  version: Pick<VersionsTable, "id" | "page_id" | "kind">,
  o: Omit<OpenOptions, "url" | "fetch">,
  use: (page: LoadedPage) => Promise<T>,
): Promise<T> {
  // Passes are checked against the server's clock.
  const now = deps.clock?.now() ?? Date.now();
  const pass = signPass(passKey(deps.config), {
    v: version.id,
    p: version.page_id,
    u: null,
    exp: now + PASS_MS,
  });
  const file = version.kind === "app" ? "" : "index.html";
  const url = `${contentOrigin(deps.config)}/c/${pass}/${file}`;
  return chromium.withPage({ ...o, url, fetch }, use);
}
