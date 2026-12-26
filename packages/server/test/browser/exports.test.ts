import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Chromium, findChromium } from "../../src/browser/index.js";
import { type Box, cropClip, locateScript } from "../../src/browser/locate.js";
import { isPublicAddress, publicFetch } from "../../src/browser/public-fetch.js";
import { firstParagraph } from "../../src/http/link-preview.js";
import { createApp, JobWorker, jobHandlers, SearchIndexer } from "../../src/index.js";
import { ownCover, paperSize } from "../../src/jobs/export.js";
import { CONFIG, useApp } from "../http/app.js";
import { ENGINES } from "../store/harness.js";

/** PDFs, covers and the text of apps (§14.5–14.7, D47) with a stand-in for the browser. */
const FAKE = fileURLToPath(new URL("./fake-chromium.mjs", import.meta.url));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

for (const engine of ENGINES) {
  describe(`exports on ${engine.name}`, () => {
    const config = { ...CONFIG, passKey: randomBytes(32) };
    const a = useApp(engine, config);
    let chromium: Chromium;
    let worker: JobWorker;
    let withBrowser: ReturnType<typeof createApp>;
    let indexer: SearchIndexer;
    const log: string[] = [];

    beforeAll(() => {
      chromium = new Chromium({ path: FAKE, idleMs: 200 });
      indexer = new SearchIndexer({ db: a.db(), blobs: a.blobs, clock: a.clock });
      withBrowser = createApp({
        db: a.db(),
        blobs: a.blobs,
        config,
        clock: a.clock,
        chromium,
        indexer,
      });
      worker = new JobWorker({
        db: a.db(),
        clock: a.clock,
        pollMs: 10,
        log: (m) => log.push(m),
        handlers: jobHandlers({
          db: a.db(),
          blobs: a.blobs,
          config,
          clock: a.clock,
          chromium,
          indexer,
        }),
      });
      worker.start();
    });
    afterAll(async () => {
      await worker.close(1000);
      await indexer.close();
      await chromium.close();
    });

    async function person() {
      const u = await a.user();
      const { secret } = await a.token(await a.signIn(u.handle));
      return { ...u, token: secret as string };
    }
    // biome-ignore lint/suspicious/noExplicitAny: JSON responses are asserted on, not typed
    type Json = any;
    async function api(token: string | null, method: string, path: string, body?: Json) {
      const raw = body instanceof Uint8Array;
      const res = await withBrowser.request(`/api/v1${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body && !raw ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) } : {}),
      });
      const bytes = Buffer.from(await res.arrayBuffer());
      const json = res.headers.get("Content-Type")?.includes("json");
      return {
        status: res.status,
        headers: res.headers,
        bytes,
        json: json ? JSON.parse(String(bytes)) : null,
      };
    }
    /** Asks until the PDF is ready or has failed. */
    async function pdf(token: string | null, page: string, body: Json = {}) {
      for (let i = 0; i < 500; i++) {
        const r = await api(token, "POST", `/pages/${page}/pdf`, body);
        if (r.json.state !== "pending") return r;
        expect(r.status).toBe(202);
        await new Promise((ok) => setTimeout(ok, 10));
        a.clock.advance(3000);
      }
      throw new Error("no PDF");
    }
    const until = async <T>(fn: () => Promise<T | null | undefined | false>): Promise<T> => {
      for (let i = 0; i < 500; i++) {
        const v = await fn();
        if (v) return v;
        await new Promise((ok) => setTimeout(ok, 10));
      }
      throw new Error("never happened");
    };
    /** What the stand-in saw: it writes that in place of a PDF. */
    const seen = (bytes: Buffer) => JSON.parse(String(bytes).replace("%PDF-fake ", ""));

    it("prints a page once per paper, for anyone who can read it", async () => {
      const [p, other] = [await person(), await person()];
      const { json } = await api(p.token, "POST", "/pages", {
        content: '<h1>R</h1><img src="http://169.254.169.254/latest"><img src="/bridge.js">',
      });
      const page = json.page.id;
      const none = await api(p.token, "GET", `/pages/${page}/pdf`);
      expect(none.json.error).toMatchObject({ code: "not_found", details: { reason: "not_made" } });
      const r = await pdf(p.token, page);
      expect(r).toMatchObject({
        status: 200,
        json: { state: "ready", version: { number: 1 }, paper: "a4", landscape: false },
      });
      const file = await api(p.token, "GET", r.json.url.replace("/api/v1", ""));
      expect(file.headers.get("Content-Type")).toBe("application/pdf");
      expect(file.headers.get("Content-Disposition")).toBe('attachment; filename="r.pdf"');
      expect(file.bytes.length).toBe(r.json.size);
      const s = seen(file.bytes);
      expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:7421\/c\/.+\/index\.html$/);
      expect(s.text).toContain("<h1>R</h1>");
      // As sandboxed as in the reader, with nothing but the content origin in reach.
      expect(s.csp).toMatch(/; sandbox allow-scripts$/);
      expect(
        Object.fromEntries(s.got.map(([u, x]: string[]) => [new URL(u as string).pathname, x])),
      ).toEqual({
        "/latest": "BlockedByClient",
        "/bridge.js": 200,
      });
      expect(s.params).toMatchObject({
        printBackground: true,
        preferCSSPageSize: true,
        paperWidth: 210 / 25.4,
      });
      expect(s.args).toContain("--host-resolver-rules=MAP * ~NOTFOUND");
      expect(s.args).not.toContain("--no-sandbox");

      const wide = await pdf(p.token, page, { paper: "letter", landscape: true, version: "1" });
      expect(
        seen((await api(p.token, "GET", wide.json.url.replace("/api/v1", ""))).bytes).params,
      ).toMatchObject({
        paperWidth: 11,
        paperHeight: 8.5,
      });

      for (const who of [other.token, null]) {
        expect((await api(who, "POST", `/pages/${page}/pdf`, {})).status).toBe(404);
        expect((await api(who, "GET", `/pages/${page}/pdf`)).status).toBe(404);
        expect((await api(who, "GET", `/pages/${page}/cover`)).status).toBe(404);
      }
      expect((await api(p.token, "POST", `/pages/${page}/pdf`, { paper: "a3" })).status).toBe(400);
    });

    it("prints a deck one slide per page, without its notes", async () => {
      const p = await person();
      const { json } = await api(p.token, "POST", "/pages", {
        content: '<section class="slide">1</section><section class="slide">2</section>',
      });
      const r = await pdf(p.token, json.page.id, { landscape: true });
      expect(r.json).toMatchObject({ paper: "slide", landscape: false });
      const s = seen((await api(p.token, "GET", r.json.url.replace("/api/v1", ""))).bytes);
      expect(s.params).toMatchObject({ paperWidth: 13.333, paperHeight: 7.5, marginTop: 0 });
      expect(s.style).toContain("break-after: page");
      expect(s.style).toMatch(/aside\.notes \{ display: none/);
    });

    it("says when a page can't be printed, and tries again later", async () => {
      const p = await person();
      const { json } = await api(p.token, "POST", "/pages", { content: "<h1>CRASH</h1>" });
      const r = await pdf(p.token, json.page.id);
      expect(r.json).toMatchObject({ state: "failed", url: null });
      // The browser is started again for the next page.
      const ok = await api(p.token, "POST", "/pages", { content: "<h1>fine</h1>" });
      expect((await pdf(p.token, ok.json.page.id)).json.state).toBe("ready");
      a.clock.advance(11 * 60_000);
      const again = await api(p.token, "POST", `/pages/${json.page.id}/pdf`, {});
      expect(again.json.state).toBe("pending");
      expect(log.join("\n")).not.toContain(json.page.id);
    });

    it("makes covers, and takes the one a page names", async () => {
      const p = await person();
      const one = await api(p.token, "POST", "/pages", { content: "<h1>x</h1>" });
      expect(one.json.page.cover).toBeNull();
      const page = one.json.page.id;
      const live = await until(async () => {
        const g = await api(p.token, "GET", `/pages/${page}`);
        return g.json.page.cover && g.json.page;
      });
      expect(live.cover).toBe(`/api/v1/pages/${page}/cover?version=1`);
      const jpeg = await api(p.token, "GET", live.cover.replace("/api/v1", ""));
      expect(jpeg.headers.get("Content-Type")).toBe("image/jpeg");

      // Link previews of public pages show it, and nobody else's do (§8.7).
      const reader = async () =>
        String(
          (await withBrowser.request(`/p/${page}`)).status === 200
            ? await (await withBrowser.request(`/p/${page}`)).text()
            : "",
        );
      expect(await reader()).not.toContain("og:");
      await api(p.token, "PATCH", `/pages/${page}`, { visibility: "public" });
      expect(await reader()).toContain(
        `<meta property="og:image" content="${config.publicUrl}${live.cover}">`,
      );
      expect((await api(null, "GET", live.cover.replace("/api/v1", ""))).status).toBe(200);

      const asset = (await api(p.token, "POST", `/assets?page=${page}`, PNG)).json;
      const two = await api(p.token, "POST", `/pages/${page}/versions`, {
        content: `<head><meta property="og:image" content="/assets/${asset.id}"></head><h1>y</h1>`,
        base_version: one.json.version.id,
      });
      // Until the new one is there, the old one stands in.
      expect(two.json.page.cover).toBe(live.cover);
      await until(
        async () => (await api(p.token, "GET", `/pages/${page}/cover?version=2`)).status === 200,
      );
      const named = await api(p.token, "GET", `/pages/${page}/cover`);
      expect(named.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(named.bytes)).toEqual(PNG);
    });

    it("reads what an app shows, for agents and for search", async () => {
      const p = await person();
      const html = "<title>Tool</title>";
      const sha256 = Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html)),
      ).toString("hex");
      await api(p.token, "PUT", `/blobs/${sha256}`, new TextEncoder().encode(html));
      const { json } = await api(p.token, "POST", "/pages", {
        manifest: { entry: "index.html", files: { "index.html": { sha256 } } },
      });
      const page = json.page.id;
      const r = await until(async () => {
        const g = await api(p.token, "GET", `/pages/${page}/rendition`);
        return g.json.markdown && g.json;
      });
      expect(r.markdown).toContain("# Drawn by the app");
      expect(r.checks.map((c: Json) => c.code)).not.toContain("unsupported_kind");
      // The job says so itself; nothing else wakes the index here.
      const hits = await until(async () => {
        const h = await api(p.token, "GET", "/search?q=zanzibar");
        return h.json.body.items.length > 0 && h;
      });
      expect(hits.json.body.items.map((h: Json) => h.page.id)).toEqual([page]);
    });

    it("photographs what a comment is about", async () => {
      const [p, other] = [await person(), await person()];
      const { json } = await api(p.token, "POST", "/pages", { content: "<h1>x</h1>" });
      const page = json.page.id;
      const say = async (anchor: Json, more: Json = {}) =>
        (await api(p.token, "POST", `/pages/${page}/comments`, { body: "hm", anchor, ...more }))
          .json.id as string;
      const crop = async (id: string) =>
        until(async () => {
          const r = await api(p.token, "POST", `/comments/${id}/crop`);
          a.clock.advance(3000);
          return r.json.state !== "pending" && r;
        });
      const anchor = { type: "image", src: "/assets/ast_x", rect: { x: 0, y: 0, w: 0.5, h: 1 } };
      const root = await say(anchor);
      const early = await api(p.token, "GET", `/comments/${root}/crop`);
      expect(early.json.error.details).toEqual({ reason: "not_made" });
      const r = await crop(root);
      expect(r.json).toMatchObject({
        state: "ready",
        comment: root,
        version: { number: 1 },
        url: `/api/v1/comments/${root}/crop`,
      });
      const png = await api(p.token, "GET", `/comments/${root}/crop`);
      expect(png.headers.get("Content-Type")).toBe("image/png");
      // Twice the size it is shown at, because the image has twice the pixels.
      expect(JSON.parse(String(png.bytes))).toEqual({
        anchor,
        clip: { x: 88, y: 1988, width: 324, height: 74, scale: 2 },
      });
      // A reply stands for its thread.
      const reply = (
        await api(p.token, "POST", `/pages/${page}/comments`, { body: "y", parent_id: root })
      ).json.id;
      expect((await crop(reply)).json.comment).toBe(root);

      const lost = await crop(await say({ type: "element", css: "#lost", tag: "p" }));
      expect(lost.json).toMatchObject({ state: "failed", url: null });
      for (const at of [{ type: "page" }, { type: "text", quote: { exact: "x" } }]) {
        const none = await api(p.token, "POST", `/comments/${await say(at)}/crop`);
        expect(none.json.error).toMatchObject({
          code: "invalid_argument",
          details: { reason: "no_crop" },
        });
      }
      for (const method of ["POST", "GET"])
        expect((await api(other.token, method, `/comments/${root}/crop`)).status).toBe(404);
    });

    it("does without a browser", async () => {
      const p = await person();
      const made = await a.call("POST", "/api/v1/pages", {
        token: p.token,
        body: { content: "<h1>x</h1>" },
      });
      const r = await a.call("POST", `/api/v1/pages/${made.json.page.id}/pdf`, {
        token: p.token,
        body: {},
      });
      expect(r.status).toBe(503);
      expect(r.json.error).toMatchObject({
        code: "unavailable",
        retryable: false,
        details: { dependency: "chromium" },
      });
    });
  });
}

describe("the browser", () => {
  const ok = {
    fetch: async () => ({ status: 200, headers: [], body: new TextEncoder().encode("<p>hi</p>") }),
  };
  const signal = () => new AbortController().signal;

  it("stops when nothing uses it, and starts again", async () => {
    const c = new Chromium({ path: FAKE, idleMs: 30 });
    const open = () =>
      c.withPage({ url: "http://x.test/", signal: signal(), ...ok }, (p) => p.evaluate("1"));
    expect(await Promise.all([open(), open()])).toEqual([1, 1]);
    await new Promise((r) => setTimeout(r, 150));
    expect(await open()).toBe(1);
    await c.close();
    await expect(open()).rejects.toThrow("closed");
  });

  it("gives up on an aborted job with its reason", async () => {
    const c = new Chromium({ path: FAKE });
    const stop = new AbortController();
    const hang = c.withPage(
      {
        url: "http://x.test/",
        signal: stop.signal,
        fetch: async () => ({ status: 200, headers: [], body: new TextEncoder().encode("HANG") }),
      },
      async () => 1,
    );
    setTimeout(() => stop.abort(new Error("timed out")), 100);
    await expect(hang).rejects.toThrow("timed out");
    await c.close();
  });

  it("notices a job aborted while it starts", async () => {
    const c = new Chromium({ path: FAKE });
    const stop = new AbortController();
    const early = c.withPage({ url: "http://x.test/", signal: stop.signal, ...ok }, async () => 1);
    stop.abort(new Error("timed out"));
    await expect(early).rejects.toThrow("timed out");
    await c.close();
  });

  it("says why it did not start", async () => {
    const c = new Chromium({ path: "/bin/false" });
    await expect(
      c.withPage({ url: "http://x.test/", signal: signal(), ...ok }, async () => 1),
    ).rejects.toThrow(/chromium stopped \(1\)/);
  });

  it("is found by path or by name, or left off", async () => {
    expect(await findChromium("off", {})).toBeNull();
    expect(await findChromium(FAKE, {})).toBe(FAKE);
    await expect(findChromium("chromium", {})).rejects.toThrow(/full path/);
    await expect(findChromium("/nope/chromium", {})).rejects.toThrow(/no program/);
  });
});

describe("the picture of a comment", () => {
  it("keeps a margin and a size worth sending", () => {
    const at = (b: Partial<Box>) =>
      cropClip({ x: 0, y: 0, width: 100, height: 100, density: 1, ...b });
    expect(at({})).toEqual({ x: 0, y: 0, width: 112, height: 112, scale: 1 });
    expect(at({ density: 10 }).scale).toBe(3);
    const long = at({ width: 1200, height: 50_000 });
    expect(long.height).toBe(6400);
    expect(long.height * long.scale).toBe(1600);
  });

  it("puts an anchor in the script as data", () => {
    const script = locateScript({ type: "element", css: '"); alert("', tag: "p" });
    expect(script).toContain(String.raw`"css":"\"); alert(\""`);
    expect(
      () => new Function(`return ${script.slice(0, script.lastIndexOf(")({") + 1)}`),
    ).not.toThrow();
  });
});

describe("a page's description", () => {
  it.each([
    ["# T\n\nThe **p99** is [82 ms](https://x.example).\n\nMore.", "The p99 is 82 ms."],
    ["| a |\n| - |\n\n- one\n\n```js\nx\n\ny\n```\n\nText\nhere", "Text here"],
    ["# Only a title", null],
    [`${"a".repeat(300)}`, `${"a".repeat(199)}…`],
  ])("%j", (markdown, about) => expect(firstParagraph(markdown)).toBe(about));
});

describe("what pages may load", () => {
  it.each([
    ["93.184.216.34", true],
    ["2606:4700::1111", true],
    ["127.0.0.1", false],
    ["10.1.2.3", false],
    ["172.31.0.1", false],
    ["192.168.1.1", false],
    ["169.254.169.254", false],
    ["100.100.100.200", false],
    ["0.0.0.0", false],
    ["255.255.255.255", false],
    ["::1", false],
    ["::ffff:127.0.0.1", false],
    ["::ffff:93.184.216.34", false],
    ["64:ff9b::a00:1", false],
    ["fd00::1", false],
    ["fe80::1", false],
    ["2002:7f00:1::", false],
    ["localhost", false],
  ])("%s → %s", (address, ok) => expect(isPublicAddress(address)).toBe(ok));

  it.each([
    "http://example.com/",
    "https://127.0.0.1/",
    "https://[::1]/",
    "https://localhost/",
    "https://user:pw@example.com/",
    "https://2130706433/",
    "https://0x7f.1/",
  ])("refuses %s", (url) => expect(publicFetch(url)).rejects.toThrow(/not a public address/));

  it("reads the cover a page names", () => {
    const id = "ast_97v84j83kw2d";
    expect(ownCover(`<meta content="/assets/${id}" property="og:image">`)).toBe(id);
    expect(ownCover(`<meta property=og:image content=/assets/${id}>`)).toBe(id);
    expect(ownCover(`<meta property="og:image:alt" content="/assets/${id}">`)).toBeNull();
    expect(ownCover('<meta property="og:image" content="https://x.example/a.png">')).toBeNull();
  });

  it("turns the paper", () => {
    expect(paperSize({ paper: "a4", landscape: true })).toMatchObject({
      width: 297 / 25.4,
      height: 210 / 25.4,
    });
    expect(paperSize({ paper: "slide", landscape: true })).toMatchObject({ width: 13.333 });
  });
});
