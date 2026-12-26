import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createContentApp, runCleanup } from "../../src/index.js";
import { ENGINES } from "../store/harness.js";
import { CONFIG, useApp } from "./app.js";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A different picture every time, as far as sniffing and hashing go. */
const png = (size = 64) => new Uint8Array([...PNG, ...randomBytes(size - 8)]);
const text = (s: string) => new TextEncoder().encode(s);
const QUOTA = 4096;

for (const engine of ENGINES) {
  describe(`assets on ${engine.name}`, () => {
    const config = { ...CONFIG, passKey: randomBytes(32), assetQuota: { personal: QUOTA } };
    const a = useApp(engine, config);

    async function person() {
      const u = await a.user();
      const { secret: token } = await a.token(await a.signIn(u.handle));
      return { ...u, token };
    }
    type Person = Awaited<ReturnType<typeof person>>;

    const put = (p: Person, body: Uint8Array, query: Record<string, string> = {}) =>
      a.call("POST", `/api/v1/assets?${new URLSearchParams(query)}`, { token: p.token, body });
    const publish = (p: Person, content: string, o: Record<string, unknown> = {}) =>
      a.call("POST", "/api/v1/pages", { token: p.token, body: { content, ...o } });
    const update = (p: Person, page: string, content: string, base: string) =>
      a.call("POST", `/api/v1/pages/${page}/versions`, {
        token: p.token,
        body: { content, base_version: base },
      });
    const get = (p: Person | null, path: string) =>
      a.call("GET", `/api/v1${path}`, p ? { token: p.token } : {});
    const grant = (p: Person, page: string, to: Person, scope: string) =>
      a.call("PUT", `/api/v1/pages/${page}/grants/${to.handle}`, {
        token: p.token,
        body: { scope },
      });

    /** Asks for a pass as `p` and fetches `path` under it on the content origin. */
    async function onContentOrigin(
      p: Person,
      page: string,
      path: string,
      headers: Record<string, string> = {},
      version?: number,
    ) {
      const pass = await a.call("POST", `/api/v1/pages/${page}/passes`, {
        token: p.token,
        body: version ? { version: String(version) } : {},
      });
      const app = createContentApp({ db: a.db(), blobs: a.blobs, config, clock: a.clock });
      const url = new URL(pass.json.url);
      return app.request(url.pathname.replace("index.html", path), { headers });
    }

    it("stores a file with the type its bytes say", async () => {
      const p = await person();
      const bytes = png();
      const res = await put(p, bytes, { filename: "C:\\tmp\\chart.png", alt: " Latency " });
      expect(res.status).toBe(201);
      expect(res.json).toMatchObject({
        url: `/assets/${res.json.id}`,
        page_id: null,
        filename: "chart.png",
        alt: "Latency",
        mime: "image/png",
        size: bytes.length,
        owner: { id: p.user.id },
      });
      const one = await get(p, `/assets/${res.json.id}`);
      expect(one.json).toEqual(res.json);
      const raw = await a.app().request(`/api/v1/assets/${res.json.id}/content`, {
        headers: { Authorization: `Bearer ${p.token}` },
      });
      expect(new Uint8Array(await raw.arrayBuffer())).toEqual(bytes);
      expect(raw.headers.get("Content-Type")).toBe("image/png");
    });

    it.each([
      ["an HTML page", "<!doctype html><script>alert(1)</script>", "text/plain"],
      ["an SVG", '<?xml version="1.0"?><svg xmlns="x"><script>1</script></svg>', "image/svg+xml"],
      ["JSON", '{"a":1}', "application/json"],
    ])("gives %s only as a download on the app origin", async (_, body, mime) => {
      const p = await person();
      const res = await put(p, text(body));
      expect(res.json.mime).toBe(mime);
      const raw = await get(p, `/assets/${res.json.id}/content`);
      expect(raw.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(raw.headers.get("Content-Disposition")).toMatch(/^attachment;/);
      expect(raw.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(raw.headers.get("Content-Security-Policy")).toContain("sandbox");
    });

    it("moves an uploaded file to the page that uses it, and shows it to that page's readers", async () => {
      const [owner, reader, stranger] = [await person(), await person(), await person()];
      const bytes = png();
      const { id } = (await put(owner, bytes)).json;
      expect((await get(reader, `/assets/${id}`)).status).toBe(404);

      const res = await publish(owner, `<h1>x</h1><img alt="c" src="/assets/${id}">`, {
        visibility: "private",
      });
      expect(res.status).toBe(201);
      expect(res.json.missing_assets).toBeUndefined();
      const page = res.json.page.id;
      expect((await get(owner, `/assets/${id}`)).json.page_id).toBe(page);

      // Not to anyone else, on either origin.
      expect((await get(reader, `/assets/${id}`)).status).toBe(404);
      expect((await get(null, `/assets/${id}`)).status).toBe(404);
      await grant(owner, page, reader, "read");
      expect((await get(reader, `/assets/${id}/content`)).status).toBe(200);
      expect((await get(stranger, `/assets/${id}/content`)).status).toBe(404);

      const html = await (await onContentOrigin(reader, page, "index.html")).text();
      expect(html).toContain(`src="assets/${id}"`);
      const img = await onContentOrigin(reader, page, `assets/${id}`);
      expect(img.status).toBe(200);
      expect(new Uint8Array(await img.arrayBuffer())).toEqual(bytes);
      expect(img.headers.get("Content-Type")).toBe("image/png");
      expect(img.headers.get("Content-Security-Policy")).toMatch(/^default-src 'none'.*sandbox$/);
      expect(img.headers.get("Access-Control-Allow-Origin")).toBe("*");
    });

    it("serves byte ranges, as Safari needs for video", async () => {
      const p = await person();
      const bytes = png(100);
      const { id } = (await put(p, bytes)).json;
      const page = (await publish(p, `<video src="/assets/${id}">`)).json.page.id;
      const range = async (r: string) => {
        const res = await onContentOrigin(p, page, `assets/${id}`, { Range: r });
        return [res.status, res.headers.get("Content-Range"), (await res.arrayBuffer()).byteLength];
      };
      expect(await range("bytes=0-1")).toEqual([206, "bytes 0-1/100", 2]);
      expect(await range("bytes=90-")).toEqual([206, "bytes 90-99/100", 10]);
      expect(await range("bytes=-5")).toEqual([206, "bytes 95-99/100", 5]);
      expect(await range("bytes=100-")).toEqual([416, "bytes */100", 0]);
      expect(await range("lines=1-2")).toEqual([200, null, 100]);
    });

    it("never shows an asset its publisher can't read, and says which are missing", async () => {
      const [victim, other] = [await person(), await person()];
      const secret = (await put(victim, png())).json.id;
      const nowhere = "ast_000000000000";
      const res = await publish(
        other,
        `<img src="/assets/${secret}"><img src="/assets/${nowhere}">`,
      );
      expect(res.status).toBe(201);
      expect(res.json.missing_assets).toEqual([secret, nowhere]);
      const page = res.json.page.id;
      expect((await onContentOrigin(other, page, `assets/${secret}`)).status).toBe(404);
      expect((await get(victim, `/assets/${secret}`)).json.page_id).toBeNull();
      // Nor through a pass for a page that doesn't name it.
      const mine = (await publish(victim, "<p>no images</p>")).json.page.id;
      expect((await onContentOrigin(victim, mine, `assets/${secret}`)).status).toBe(404);
    });

    it("lets a page reuse another page's image, also after an editor who can't read that page", async () => {
      const [owner, editor] = [await person(), await person()];
      const { id } = (await put(owner, png())).json;
      const first = (await publish(owner, `<img src="/assets/${id}">`, { visibility: "private" }))
        .json.page.id;
      const second = await publish(owner, `<p>1</p><img src="/assets/${id}">`, {
        visibility: "private",
      });
      expect(second.json.missing_assets).toBeUndefined();
      const page = second.json.page.id;
      expect((await get(owner, `/assets/${id}`)).json.page_id).toBe(first);
      await grant(owner, page, editor, "edit");
      const v2 = await update(
        editor,
        page,
        `<p>2</p><img src="/assets/${id}">`,
        second.json.version.id,
      );
      expect(v2.status).toBe(201);
      expect(v2.json.missing_assets).toBeUndefined();
      expect((await onContentOrigin(editor, page, `assets/${id}`)).status).toBe(200);
      expect((await get(editor, `/pages/${page}/assets`)).json.items).toMatchObject([
        { id, use: { live: true, versions: [2, 1] } },
      ]);
    });

    it("picks up a file uploaded after the page when the same body is published again", async () => {
      const p = await person();
      const { id } = (await put(p, png())).json;
      const v1 = await publish(p, "<p>first</p>");
      const page = v1.json.page.id;
      // Named before the publisher could read it: taken from someone else's account.
      const q = await person();
      const theirs = (await put(q, png())).json.id;
      const body = `<img src="/assets/${id}"><img src="/assets/${theirs}">`;
      const v2 = await update(p, page, body, v1.json.version.id);
      expect(v2.json.missing_assets).toEqual([theirs]);
      const shared = await publish(q, `<img src="/assets/${theirs}">`, { visibility: "private" });
      await grant(q, shared.json.page.id, p, "read");
      const again = await update(p, page, body, v2.json.version.id);
      expect(again.json).toMatchObject({ unchanged: true });
      expect(again.json.missing_assets).toBeUndefined();
      expect((await onContentOrigin(p, page, `assets/${theirs}`)).status).toBe(200);
    });

    it("answers a repeated upload with the asset that is already there", async () => {
      const [p, editor] = [await person(), await person()];
      const bytes = png();
      const page = (await publish(p, "<p>x</p>", { visibility: "private" })).json.page.id;
      const one = await put(p, bytes, { page });
      expect([one.status, one.json.page_id]).toEqual([201, page]);
      await grant(p, page, editor, "edit");
      const two = await put(editor, bytes, { page });
      expect([two.status, two.json.id]).toEqual([200, one.json.id]);
      // Another page gets its own.
      expect((await put(p, bytes)).json.id).not.toBe(one.json.id);
    });

    it("refuses uploads to pages the caller can't edit", async () => {
      const [p, reader] = [await person(), await person()];
      const page = (await publish(p, "<p>x</p>", { visibility: "private" })).json.page.id;
      expect((await put(reader, png(), { page })).status).toBe(404);
      await grant(p, page, reader, "read");
      expect((await put(reader, png(), { page })).status).toBe(403);
      expect((await a.call("POST", "/api/v1/assets", { body: png() })).status).toBe(401);
      expect((await put(p, new Uint8Array())).status).toBe(400);
    });

    it("keeps a space within its quota", async () => {
      const p = await person();
      const first = await put(p, png(3000));
      expect(first.status).toBe(201);
      const over = await put(p, png(2000));
      expect(over.status).toBe(413);
      expect(over.json.error).toMatchObject({
        code: "payload_too_large",
        details: { reason: "quota", limit: QUOTA, used: 3000, size: 2000 },
      });
      // Two at once can't both take what is left.
      const both = await Promise.all([put(p, png(800)), put(p, png(800))]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 413]);
      // Deleting frees it.
      const del = await a.call("DELETE", `/api/v1/assets/${first.json.id}`, { token: p.token });
      expect(del.status).toBe(204);
      expect((await put(p, png(2000))).status).toBe(201);
    });

    it("deletes an asset no live page uses, and only then", async () => {
      const [p, editor, reader] = [await person(), await person(), await person()];
      const { id } = (await put(p, png())).json;
      const v1 = await publish(p, `<img src="/assets/${id}">`, { visibility: "private" });
      const page = v1.json.page.id;
      await grant(p, page, editor, "edit");
      await grant(p, page, reader, "read");
      const del = (who: Person) => a.call("DELETE", `/api/v1/assets/${id}`, { token: who.token });
      const refused = await del(p);
      expect(refused.status).toBe(409);
      expect(refused.json.error.details).toEqual({
        reason: "referenced",
        referenced_by: [{ page, version: 1 }],
        hidden: 0,
      });
      await update(p, page, "<p>no image now</p>", v1.json.version.id);
      expect((await del(reader)).status).toBe(403);
      expect((await del(await person())).status).toBe(404);
      expect((await del(editor)).status).toBe(204);
      expect((await del(editor)).status).toBe(204);
      expect((await get(p, `/assets/${id}`)).status).toBe(404);
      expect((await get(p, `/pages/${page}/assets`)).json.items).toEqual([]);
      expect((await onContentOrigin(p, page, `assets/${id}`, {}, 1)).status).toBe(404);
    });

    it("counts, but doesn't name, pages the caller can't read that still use an asset", async () => {
      const [p, q] = [await person(), await person()];
      const { id } = (await put(p, png())).json;
      const page = (await publish(p, `<img src="/assets/${id}">`, { visibility: "private" })).json;
      await grant(p, page.page.id, q, "read");
      await publish(q, `<img src="/assets/${id}">`, { visibility: "private" });
      await update(p, page.page.id, "<p>none</p>", page.version.id);
      const res = await a.call("DELETE", `/api/v1/assets/${id}`, { token: p.token });
      expect(res.status).toBe(409);
      expect(res.json.error.details).toEqual({
        reason: "referenced",
        referenced_by: [],
        hidden: 1,
      });
    });

    it("pages through my assets, newest first", async () => {
      const p = await person();
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        ids.unshift((await put(p, png())).json.id);
        a.clock.t += 1;
      }
      const one = await get(p, "/assets?limit=2");
      const two = await get(p, `/assets?limit=2&cursor=${one.json.next_cursor}`);
      expect([...one.json.items, ...two.json.items].map((x: { id: string }) => x.id)).toEqual(ids);
      expect(two.json.next_cursor).toBeNull();
    });

    it("purges a page's assets with it, except those another page still shows", async () => {
      const p = await person();
      const only = (await put(p, png())).json.id;
      const shared = (await put(p, png())).json.id;
      const gone = (await publish(p, `<img src="/assets/${only}"><img src="/assets/${shared}">`))
        .json.page.id;
      const kept = (await publish(p, `<img src="/assets/${shared}">`)).json.page.id;
      await a.call("DELETE", `/api/v1/pages/${gone}`, { token: p.token });
      a.clock.t += 31 * 24 * 60 * 60 * 1000;
      const r = await runCleanup({ db: a.db(), clock: a.clock });
      expect(r.pages_failed).toBe(0);
      const rows = await a
        .ctx()
        .q.selectFrom("assets")
        .selectAll()
        .where("id", "in", [only, shared])
        .execute();
      expect(rows.map((x) => [x.id, x.page_id])).toEqual([[shared, null]]);
      expect((await onContentOrigin(p, kept, `assets/${shared}`)).status).toBe(200);
    });
  });
}
