import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createContentApp, runCleanup } from "../../src/index.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG, useApp } from "./app.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const DAY = 24 * 60 * 60 * 1000;
const QUOTA = 20_000;

/** What a small Vite build looks like, with addresses from the root (its default). */
const build = (tag: string): Record<string, string> => ({
  "index.html": `<!doctype html><html><head><title>Board</title><script type="module" crossorigin src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css"></head><body><div id="root"></div></body></html>`,
  "assets/app.js": `document.title = ${JSON.stringify(tag)};`,
  "assets/app.css": "body{background:url(/img/bg.svg)}",
  "img/bg.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
});

for (const engine of ENGINES) {
  describe(`web app pages on ${engine.name}`, () => {
    const config = { ...CONFIG, passKey: randomBytes(32), assetQuota: { personal: QUOTA } };
    const a = useApp(engine, config);

    async function person() {
      const u = await a.user();
      const { secret: token } = await a.token(await a.signIn(u.handle));
      return { ...u, token };
    }
    type Person = Awaited<ReturnType<typeof person>>;

    const post = (p: Person, path: string, body: Record<string, unknown>) =>
      a.call("POST", `/api/v1${path}`, { token: p.token, body });
    const put = (p: Person, body: string, hash = sha(body)) =>
      a.call("PUT", `/api/v1/blobs/${hash}`, {
        token: p.token,
        body: new TextEncoder().encode(body),
      });
    const manifest = (files: Record<string, string>, o: Record<string, unknown> = {}) => ({
      entry: "index.html",
      files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, { sha256: sha(v) }])),
      ...o,
    });
    const check = async (p: Person, files: string[], page?: string): Promise<string[]> =>
      (await post(p, "/blobs:check", { sha256: files.map(sha), ...(page ? { page } : {}) })).json
        .missing;

    /** Uploads what the server asks for, as the CLI does, and publishes. */
    async function publish(
      p: Person,
      files: Record<string, string>,
      o: { page?: string; base?: string; manifest?: object; fields?: object } = {},
    ) {
      const missing = await check(p, Object.values(files), o.page);
      for (const f of new Set(Object.values(files)))
        if (missing.includes(sha(f))) expect((await put(p, f)).status).toBe(204);
      const body = { manifest: manifest(files, { ...o.manifest }), ...o.fields };
      const res = o.page
        ? await post(p, `/pages/${o.page}/versions`, { ...body, base_version: o.base })
        : await post(p, "/pages", body);
      return { ...res, uploaded: missing.length };
    }

    async function content(p: Person, page: string) {
      const pass = await post(p, `/pages/${page}/passes`, {});
      const app = createContentApp({ db: a.db(), blobs: a.blobs, config, clock: a.clock });
      const root = new URL(pass.json.url).pathname;
      expect(root).toMatch(/^\/c\/[^/]+\/$/);
      return {
        root,
        get: (path: string, headers: Record<string, string> = {}) =>
          app.request(root + path, { headers }),
      };
    }
    const PAGE = { Accept: "text/html,application/xhtml+xml" };

    it("sends only the changed file the second time", async () => {
      const p = await person();
      const one = await publish(p, build("one"));
      expect(one.status).toBe(201);
      expect(one.uploaded).toBe(4);
      expect(one.json).toMatchObject({
        page: { kind: "app", title: "Board" },
        version: { kind: "app", number: 1 },
      });
      const o = { page: one.json.page.id, base: one.json.version.id };
      const two = await publish(p, build("two"), o);
      expect(two.uploaded).toBe(1);
      expect(two.json.version.number).toBe(2);

      const same = await publish(p, build("two"), { ...o, base: two.json.version.id });
      expect(same.uploaded).toBe(0);
      expect(same.json).toMatchObject({ unchanged: true, version: { number: 2 } });

      const diff = await a.call("GET", `/api/v1/pages/${o.page}/diff?from=1&to=2`, {
        token: p.token,
      });
      const changed = (diff.json.unified as string).split("\n").filter((l) => /^[-+] /.test(l));
      expect(changed).toHaveLength(2);
      expect(changed[0]).toContain('"assets/app.js"');
    });

    it("stores sizes and types the server worked out", async () => {
      const p = await person();
      const files = build("x");
      const { json } = await publish(p, files);
      const raw = await a.call("GET", `/api/v1/pages/${json.page.id}/content`, { token: p.token });
      expect(raw.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
      expect(raw.json).toMatchObject({ entry: "index.html", spa: false });
      expect(raw.json.files["assets/app.js"]).toEqual({
        sha256: sha(files["assets/app.js"] as string),
        size: files["assets/app.js"]?.length,
        mime: "text/javascript",
      });
    });

    it("serves the files under the pass, with addresses that resolve there", async () => {
      const p = await person();
      const { json } = await publish(p, build("x"));
      const c = await content(p, json.page.id);
      const start = await c.get("");
      expect(start.status).toBe(302);
      expect(start.headers.get("Location")).toBe(`${c.root}index.html`);

      const html = await c.get("index.html");
      expect(html.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      const csp = html.headers.get("Content-Security-Policy");
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("frame-ancestors ");
      const text = await html.text();
      expect(text).toContain('src="assets/app.js"');
      expect(text).toContain('href="assets/app.css"');
      expect(text).toContain('<script src="/bridge.js"');

      const js = await c.get("assets/app.js", { Origin: "null" });
      expect(js.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
      expect(js.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(js.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await js.text()).toBe('document.title = "x";');
      expect(await (await c.get("assets/app.css")).text()).toBe(
        "body{background:url(../img/bg.svg)}",
      );
      for (const path of ["nope.js", "assets", "assets/..%2findex.html", "constructor", "%E0%A4"])
        expect((await c.get(path, PAGE)).status).toBe(404);
    });

    it("shows the entry for an app's own routes, and still 404s for missing files", async () => {
      const p = await person();
      const { json } = await publish(p, build("x"), { manifest: { spa: true } });
      const c = await content(p, json.page.id);
      const page = await c.get("settings/profile", PAGE);
      expect(page.status).toBe(200);
      const text = await page.text();
      expect(text).toContain(`<base href="${c.root}index.html">`);
      expect(text.indexOf("<base")).toBeLessThan(text.indexOf("bridge.js"));
      expect((await c.get("assets/old.js", { Accept: "*/*" })).status).toBe(404);
    });

    it("never lets a hash alone give anyone a file", async () => {
      const [owner, other, editor] = [await person(), await person(), await person()];
      const secret = `secret ${randomBytes(8).toString("hex")}`;
      const files = { "index.html": "<title>s</title>", "secret.txt": secret };
      const { json } = await publish(owner, files, { fields: { visibility: "private" } });
      const page = json.page.id;

      // Knowing the hash tells you nothing and gets you nothing.
      expect(await check(other, [secret])).toEqual([sha(secret)]);
      expect(
        (await post(other, "/blobs:check", { sha256: [sha(secret)], page })).json.error.code,
      ).toBe("not_found");
      await put(other, "<title>s</title>");
      const stolen = await post(other, "/pages", { manifest: manifest(files) });
      expect(stolen.status).toBe(400);
      expect(stolen.json.error.details).toEqual({
        field: "manifest",
        reason: "missing_files",
        missing: [sha(secret)],
      });

      // An editor of the page can keep its files, there only.
      await a.call("PUT", `/api/v1/pages/${page}/grants/${editor.handle}`, {
        token: owner.token,
        body: { scope: "edit" },
      });
      expect(await check(editor, [secret], page)).toEqual([]);
      expect(await check(editor, [secret])).toEqual([sha(secret)]);
      const next = await publish(
        editor,
        { ...files, "index.html": "<title>t</title>" },
        { page, base: json.version.id },
      );
      expect(next).toMatchObject({ status: 201, uploaded: 1 });
      expect((await post(editor, "/pages", { manifest: manifest(files) })).status).toBe(400);
    });

    it("answers a repeated publish the same way", async () => {
      const p = await person();
      const files = build("x");
      for (const f of Object.values(files)) await put(p, f);
      const send = () =>
        a.call("POST", "/api/v1/pages", {
          token: p.token,
          body: { manifest: manifest(files) },
          headers: { "Idempotency-Key": "app-publish-1" },
        });
      const [one, two] = [await send(), await send()];
      expect(one.status).toBe(201);
      expect(two.status).toBe(201);
      expect(two.json.page.id).toBe(one.json.page.id);
    });

    it("refuses bad uploads and bad requests", async () => {
      const p = await person();
      const wrong = await put(p, "one", sha("two"));
      expect(wrong.json.error.details).toEqual({ field: "body", reason: "hash_mismatch" });
      expect((await put(p, "one", "../x")).status).toBeGreaterThanOrEqual(400);
      expect((await put(p, "")).status).toBe(204); // builds do have empty files
      expect((await a.call("POST", "/api/v1/blobs:check", { body: { sha256: [] } })).status).toBe(
        401,
      );
      expect((await post(p, "/blobs:check", { sha256: ["x"] })).status).toBe(400);
      for (const body of [
        { kind: "app" },
        { kind: "app", content: "<p>x</p>" },
        { manifest: manifest(build("x")), content: "x" },
        { manifest: manifest(build("x")), kind: "html" },
        { manifest: manifest(build("x"), { entry: "nope.html" }) },
      ])
        expect((await post(p, "/pages", body)).json.error.code).toBe("invalid_argument");
    });

    it("counts files against the space's quota, each once", async () => {
      const p = await person();
      const big = "x".repeat(12_000);
      const files = { "index.html": "<title>q</title>", "data.txt": big };
      const one = await publish(p, files);
      const o = { page: one.json.page.id, base: one.json.version.id };
      // Another version with the same big file adds nothing to speak of.
      const two = await publish(p, { ...files, "index.html": "<title>r</title>" }, o);
      expect(two.status).toBe(201);
      const over = await publish(
        p,
        { ...files, "more.txt": "y".repeat(9_000) },
        { ...o, base: two.json.version.id },
      );
      expect(over.status).toBe(413);
      expect(over.json.error.details).toMatchObject({
        reason: "quota",
        limit: QUOTA,
        size: 9_000,
      });
      const live = await a.call("GET", `/api/v1/pages/${o.page}`, { token: p.token });
      expect(live.json.version.number).toBe(2);
      // Assets share it.
      const asset = await a.call("POST", "/api/v1/assets", {
        token: p.token,
        body: new Uint8Array(randomBytes(9_000)),
      });
      expect(asset.json.error.details.reason).toBe("quota");
    });

    it("says what to do when someone published another build", async () => {
      const p = await person();
      const one = await publish(p, build("one"));
      const o = { page: one.json.page.id, base: one.json.version.id };
      await publish(p, build("two"), o);
      const late = await publish(p, build("three"), o);
      expect(late.json.error).toMatchObject({
        code: "conflict",
        details: { reason: "stale_base" },
      });
      expect(late.json.error.next[0]).toBe(`awiki versions ${o.page}`);
    });

    it("turns an HTML page into an app and back", async () => {
      const p = await person();
      const html = await post(p, "/pages", { content: "<title>Plan</title><p>x</p>" });
      const app = await publish(p, build("x"), {
        page: html.json.page.id,
        base: html.json.version.id,
      });
      expect(app.json).toMatchObject({ page: { kind: "app", title: "Plan" } });
      const back = await post(p, `/pages/${html.json.page.id}/versions`, {
        content: "<p>y</p>",
        base_version: app.json.version.id,
      });
      expect(back.json.version.kind).toBe("html");
    });

    it("forgets uploads after 7 days, and a purged page's files", async () => {
      const p = await person();
      await put(p, "waiting");
      const { json } = await publish(p, build("x"));
      await a.call("DELETE", `/api/v1/pages/${json.page.id}`, { token: p.token });
      expect(await check(p, ["waiting"])).toEqual([]);
      a.clock.advance(7 * DAY);
      expect((await runCleanup({ db: a.db(), clock: a.clock })).blob_uploads).toBeGreaterThan(4);
      expect(await check(p, ["waiting"])).toEqual([sha("waiting")]);
      a.clock.advance(31 * DAY);
      expect((await runCleanup({ db: a.db(), clock: a.clock })).pages).toBeGreaterThan(0);
      const left = await a
        .db()
        .kysely.selectFrom("version_files")
        .selectAll()
        .where("version_id", "=", json.version.id)
        .execute();
      expect(left).toEqual([]);
    });
  });
}
