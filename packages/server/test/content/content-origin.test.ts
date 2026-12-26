import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendVersion,
  createApp,
  createContentApp,
  createToken,
  getPage,
  hashPassword,
  insertPage,
  MemoryBlobStore,
  recordBlob,
  type ServerConfig,
  signPass,
  softDeletePage,
  transaction,
  updatePageSettings,
} from "../../src/index.js";
import { makeUser } from "../store/fixtures.js";
import { ENGINES, uniq, useDb } from "../store/harness.js";

const BRIDGE_DIR = mkdtempSync(join(tmpdir(), "awiki-bridge-"));
writeFileSync(join(BRIDGE_DIR, "bridge.js"), "/* bridge */");

const CONFIG: ServerConfig = {
  publicUrl: "http://localhost:7420",
  contentUrl: "http://127.0.0.1:7421",
  passKey: randomBytes(32),
  bridgePath: join(BRIDGE_DIR, "bridge.js"),
};
const ORIGIN = "http://localhost:7420";
const TAG = '<script src="/bridge.js" data-parent-origin="http://localhost:7420"></script>';

for (const engine of ENGINES) {
  describe(`content origin on ${engine.name}`, () => {
    const t = useDb(engine);
    const blobs = new MemoryBlobStore();
    const deps = () => ({ db: t.db(), blobs, config: CONFIG, clock: t.clock });
    let api: ReturnType<typeof createApp> | undefined;
    let content: ReturnType<typeof createContentApp> | undefined;
    const apiApp = () => (api ??= createApp(deps()));
    const contentApp = () => (content ??= createContentApp(deps()));

    async function call(
      method: string,
      url: string,
      o: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
    ) {
      const headers: Record<string, string> = { ...o.headers };
      if (o.token) headers.Authorization = `Bearer ${o.token}`;
      if (o.body !== undefined) headers["Content-Type"] = "application/json";
      const res = await apiApp().request(url, {
        method,
        headers,
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
      });
      const text = await res.text();
      return {
        status: res.status,
        headers: res.headers,
        json: text ? JSON.parse(text) : undefined,
      };
    }
    const fetchContent = async (url: string, headers: Record<string, string> = {}) => {
      const u = new URL(url);
      const res = await contentApp().request(u.pathname, { headers });
      return { status: res.status, headers: res.headers, text: await res.text() };
    };

    async function owner() {
      const u = await makeUser(t.db(), t.clock);
      const { secret } = await createToken(
        { q: t.db().kysely, dialect: t.db().dialect, now: t.clock.now },
        { userId: u.user.id, name: "t", scopes: ["read", "write"] },
      );
      return { ...u, token: secret };
    }

    async function publish(o: {
      ownerId: string;
      spaceId: string;
      body: string;
      kind?: "html" | "md";
      visibility?: "private" | "password" | "internal" | "public";
      password?: string;
      pageId?: string;
    }) {
      const bytes = new TextEncoder().encode(o.body);
      const ref = await blobs.put(bytes);
      const passwordHash = o.password ? await hashPassword(o.password) : null;
      return transaction(
        t.db(),
        async (ctx) => {
          await recordBlob(ctx, ref.sha256, bytes.length);
          const page = o.pageId
            ? await getPage(ctx, o.pageId)
            : await insertPage(ctx, {
                spaceId: o.spaceId,
                ownerId: o.ownerId,
                slug: uniq("p"),
                title: "T",
                kind: o.kind ?? "html",
                visibility: o.visibility ?? "private",
                passwordHash,
              });
          if (!page) throw new Error("no page");
          const v = await appendVersion(ctx, page, {
            kind: o.kind ?? "html",
            title: "T",
            bodySha256: ref.sha256,
            bodySize: bytes.length,
            authorId: o.ownerId,
            baseVersionId: page.live_version_id,
            forced: false,
            provenance: { actor_id: o.ownerId },
          });
          return { page, version: v };
        },
        t.clock,
      );
    }

    it("issues a pass to readers and serves the exact body with the bridge injected", async () => {
      const o = await owner();
      const html =
        "<!doctype html><html><head><title>Hi</title></head><body><h1>Hello ünïcode</h1></body></html>";
      const { page, version } = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: html,
      });
      const res = await call("POST", `/api/v1/pages/${page.id}/passes`, { token: o.token });
      expect(res.status).toBe(201);
      expect(res.json).toMatchObject({
        version: { id: version.id, number: 1 },
        expires_at: t.clock.t + 600_000,
      });
      expect(res.json.url).toMatch(
        /^http:\/\/127\.0\.0\.1:7421\/c\/[\w-]+\.[\w-]{43}\/index\.html$/,
      );

      const got = await fetchContent(res.json.url);
      expect(got.status).toBe(200);
      expect(got.text).toBe(html.replace("<head>", `<head>${TAG}`));
      expect(got.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(got.headers.get("Cache-Control")).toBe("private, max-age=600, immutable");
      expect(got.headers.get("Content-Security-Policy")).toContain(`frame-ancestors ${ORIGIN}`);
      expect(got.headers.get("Content-Security-Policy")).toContain("form-action 'none'");
      expect(got.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(got.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(got.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
      expect(got.headers.get("Permissions-Policy")).toContain("camera=()");
      expect(got.headers.get("Set-Cookie")).toBeNull();

      // An app cookie changes nothing: the content origin has no sessions.
      const withCookie = await fetchContent(res.json.url, {
        Cookie: "awiki_session=whatever; awiki_unlock_x=y",
      });
      expect(withCookie.status).toBe(200);
      expect(withCookie.text).toBe(got.text);
      expect(withCookie.headers.get("Set-Cookie")).toBeNull();

      const bridge = await fetchContent("http://127.0.0.1:7421/bridge.js");
      expect(bridge.status).toBe(200);
      expect(bridge.text).toBe("/* bridge */");
      expect(bridge.headers.get("Content-Type")).toMatch(/javascript/);
    });

    it("refuses passes per §12.9: private 404, deleted 410/404, anonymous 404", async () => {
      const o = await owner();
      const stranger = await owner();
      const { page } = await publish({ ownerId: o.user.id, spaceId: o.space.id, body: "<p>x</p>" });
      const s = await call("POST", `/api/v1/pages/${page.id}/passes`, { token: stranger.token });
      expect(s.status).toBe(404);
      expect((await call("POST", `/api/v1/pages/${page.id}/passes`)).status).toBe(404);
      expect(
        (await call("POST", "/api/v1/pages/pg_000000000000/passes", { token: o.token })).status,
      ).toBe(404);
      expect((await call("POST", "/api/v1/pages/nonsense/passes", { token: o.token })).status).toBe(
        404,
      );

      const live = await getPage(
        { q: t.db().kysely, dialect: t.db().dialect, now: t.clock.now },
        page.id,
      );
      if (!live) throw new Error("no page");
      await softDeletePage({ q: t.db().kysely, dialect: t.db().dialect, now: t.clock.now }, live);
      const gone = await call("POST", `/api/v1/pages/${page.id}/passes`, { token: o.token });
      expect(gone.status).toBe(410);
      expect(gone.json.error.details).toEqual({
        deleted_at: t.clock.t,
        purge_at: t.clock.t + 30 * 86400_000,
      });
      expect(
        (await call("POST", `/api/v1/pages/${page.id}/passes`, { token: stranger.token })).status,
      ).toBe(404);
    });

    it("serves public pages to anyone and selects versions", async () => {
      const o = await owner();
      const v1 = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: "<p>one</p>",
        visibility: "public",
      });
      const v2 = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: "<p>two</p>",
        pageId: v1.page.id,
      });
      const live = await call("POST", `/api/v1/pages/${v1.page.id}/passes`);
      expect(live.json.version).toEqual({ id: v2.version.id, number: 2 });
      expect((await fetchContent(live.json.url)).text).toBe(`${TAG}<p>two</p>`);

      for (const sel of ["1", "v1", v1.version.id]) {
        const r = await call("POST", `/api/v1/pages/${v1.page.id}/passes`, {
          body: { version: sel },
        });
        expect(r.json.version.number).toBe(1);
        expect((await fetchContent(r.json.url)).text).toBe(`${TAG}<p>one</p>`);
      }
      expect(
        (await call("POST", `/api/v1/pages/${v1.page.id}/passes`, { body: { version: "9" } }))
          .status,
      ).toBe(404);
      expect(
        (await call("POST", `/api/v1/pages/${v1.page.id}/passes`, { body: { version: "latest" } }))
          .status,
      ).toBe(400);
      // A version id from another page is not this page's version.
      const other = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: "<p>z</p>",
        visibility: "public",
      });
      expect(
        (
          await call("POST", `/api/v1/pages/${v1.page.id}/passes`, {
            body: { version: other.version.id },
          })
        ).status,
      ).toBe(404);
    });

    it("serves nothing for expired, tampered or mismatched passes", async () => {
      const o = await owner();
      const a = await publish({ ownerId: o.user.id, spaceId: o.space.id, body: "<p>a</p>" });
      const r = await call("POST", `/api/v1/pages/${a.page.id}/passes`, { token: o.token });
      const url: string = r.json.url;
      const pass = url.split("/c/")[1]?.split("/")[0] ?? "";
      const tampered = url.replace(
        pass,
        `${pass.slice(0, 4)}${pass[4] === "A" ? "B" : "A"}${pass.slice(5)}`,
      );
      for (const bad of [
        tampered,
        url.replace(pass, "junk"),
        "http://127.0.0.1:7421/c/x.y/index.html",
      ]) {
        const res = await fetchContent(bad);
        expect(res.status).toBe(404);
        expect(res.text).not.toContain("<p>a</p>");
        expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      }
      // A correctly signed pass whose version belongs to another page.
      const b = await publish({ ownerId: o.user.id, spaceId: o.space.id, body: "<p>b</p>" });
      const forged = signPass(CONFIG.passKey as Uint8Array, {
        v: b.version.id,
        p: a.page.id,
        u: null,
        exp: t.clock.t + 1000,
      });
      expect((await fetchContent(`http://127.0.0.1:7421/c/${forged}/index.html`)).status).toBe(404);
      t.clock.advance(600_000);
      expect((await fetchContent(url)).status).toBe(404);
    });

    it("unlocks password pages with a cookie or a token, and refuses wrong passwords", async () => {
      const o = await owner();
      const reader = await owner();
      const { page } = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: "<p>secret</p>",
        visibility: "password",
        password: "open sesame",
      });
      const locked = await call("POST", `/api/v1/pages/${page.id}/passes`, { token: reader.token });
      expect(locked.status).toBe(403);
      expect(locked.json.error.details).toEqual({ need: "read", reason: "password_required" });
      expect(
        (await call("POST", `/api/v1/pages/${page.id}/passes`)).json.error.details.reason,
      ).toBe("password_required");

      const wrong = await call("POST", `/api/v1/pages/${page.id}/unlock`, {
        body: { password: "nope" },
      });
      expect(wrong.status).toBe(403);
      expect(wrong.json.error.details).toEqual({ need: "read", reason: "password_required" });

      const ok = await call("POST", `/api/v1/pages/${page.id}/unlock`, {
        body: { password: "open sesame" },
      });
      expect(ok.status).toBe(200);
      expect(ok.json).toMatchObject({ page_id: page.id, expires_at: t.clock.t + 86400_000 });
      const setCookie = ok.headers.get("set-cookie") ?? "";
      expect(setCookie).toMatch(new RegExp(`awiki_unlock_${page.id}=`));
      expect(setCookie).toMatch(/HttpOnly/i);
      const cookie = setCookie.split(";")[0] ?? "";

      const viaCookie = await call("POST", `/api/v1/pages/${page.id}/passes`, {
        headers: { Cookie: cookie },
      });
      expect(viaCookie.status).toBe(201);
      const viaHeader = await call("POST", `/api/v1/pages/${page.id}/passes`, {
        token: reader.token,
        headers: { "X-Awiki-Unlock": ok.json.unlock_token },
      });
      expect(viaHeader.status).toBe(201);
      expect((await fetchContent(viaHeader.json.url)).text).toContain("<p>secret</p>");

      // An unlock for one page doesn't open another.
      const second = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: "<p>other</p>",
        visibility: "password",
        password: "open sesame",
      });
      const cross = await call("POST", `/api/v1/pages/${second.page.id}/passes`, {
        headers: {
          "X-Awiki-Unlock": ok.json.unlock_token,
          Cookie: cookie.replace(page.id, second.page.id),
        },
      });
      expect(cross.status).toBe(403);

      // A new password revokes earlier unlocks, cookie and token alike.
      const ctx = { q: t.db().kysely, dialect: t.db().dialect, now: t.clock.now };
      const current = await getPage(ctx, page.id);
      if (!current) throw new Error("no page");
      await updatePageSettings(ctx, current, { password_hash: await hashPassword("new one") });
      const passWith = (headers: Record<string, string>, token?: string) =>
        call("POST", `/api/v1/pages/${page.id}/passes`, token ? { token, headers } : { headers });
      expect((await passWith({ Cookie: cookie })).status).toBe(403);
      expect(
        (await passWith({ "X-Awiki-Unlock": ok.json.unlock_token }, reader.token)).status,
      ).toBe(403);
      const again = await call("POST", `/api/v1/pages/${page.id}/unlock`, {
        body: { password: "new one" },
      });
      const cookie2 = (again.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      expect((await passWith({ Cookie: cookie2 })).status).toBe(201);

      t.clock.advance(86400_000);
      expect((await passWith({ Cookie: cookie2 })).status).toBe(403);
    });

    it("answers 404 to unlock attempts on pages that are not password pages", async () => {
      const o = await owner();
      const { page } = await publish({ ownerId: o.user.id, spaceId: o.space.id, body: "<p>x</p>" });
      expect(
        (await call("POST", `/api/v1/pages/${page.id}/unlock`, { body: { password: "x" } })).status,
      ).toBe(404);
      expect(
        (await call("POST", "/api/v1/pages/pg_000000000000/unlock", { body: { password: "x" } }))
          .status,
      ).toBe(404);
      expect((await call("POST", `/api/v1/pages/${page.id}/unlock`, { body: {} })).status).toBe(
        400,
      );
    });

    it("rate-limits wrong unlock passwords per page and client", async () => {
      const o = await owner();
      const { page } = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: "<p>s</p>",
        visibility: "password",
        password: "pw",
      });
      for (let i = 0; i < 10; i++) {
        expect(
          (await call("POST", `/api/v1/pages/${page.id}/unlock`, { body: { password: "x" } }))
            .status,
        ).toBe(403);
      }
      const limited = await call("POST", `/api/v1/pages/${page.id}/unlock`, {
        body: { password: "pw" },
      });
      expect(limited.status).toBe(429);
      // A client-written X-Forwarded-For doesn't make it a new client (trust_proxy is 0).
      const spoofed = await call("POST", `/api/v1/pages/${page.id}/unlock`, {
        body: { password: "pw" },
        headers: { "X-Forwarded-For": "10.0.0.2" },
      });
      expect(spoofed.status).toBe(429);
    });

    it("draws Mermaid diagrams, without changing what is stored", async () => {
      const o = await owner();
      const html =
        '<h1>Flow</h1><pre class="mermaid">flowchart LR\nA[请求] --&gt; B</pre><p>End</p>';
      const { page, version } = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: html,
      });
      const res = await call("POST", `/api/v1/pages/${page.id}/passes`, { token: o.token });
      const got = await fetchContent(res.json.url);
      expect(got.text).toMatch(/<h1>Flow<\/h1><style [\s\S]*<figure class="awiki-diagram">.*<svg /);
      expect(got.text).toContain("</figure><p>End</p>");
      expect(got.text).not.toContain('<pre class="mermaid">');
      const stored = await blobs.get(version.body_sha256);
      expect(new TextDecoder().decode(stored ?? new Uint8Array())).toBe(html);
    });

    it("renders Markdown pages escaped inside an HTML document", async () => {
      const o = await owner();
      const { page } = await publish({
        ownerId: o.user.id,
        spaceId: o.space.id,
        body: "# Title\n\n<script>alert(1)</script>",
        kind: "md",
      });
      const r = await call("POST", `/api/v1/pages/${page.id}/passes`, { token: o.token });
      const got = await fetchContent(r.json.url);
      expect(got.text).toContain(TAG);
      expect(got.text).toContain("# Title");
      expect(got.text).not.toContain("<script>alert");
      expect(got.text).toContain("&#60;script&#62;");
    });
  });
}
