import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cssOf } from "../../src/http/shell-assets.js";
import { passKey, type ServerConfig, verifyPass } from "../../src/index.js";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

// A stand-in for `packages/reader/dist/shell`, so these tests don't need a reader build.
const SHELL = mkdtempSync(join(tmpdir(), "awiki-shell-"));
mkdirSync(join(SHELL, ".vite"));
mkdirSync(join(SHELL, "assets"));
writeFileSync(
  join(SHELL, ".vite", "manifest.json"),
  JSON.stringify({
    "src/shell/main.tsx": {
      file: "assets/main-abc123.js",
      isEntry: true,
      css: ["assets/main-def456.css"],
    },
    "src/home/main.tsx": {
      file: "assets/home-111aaa.js",
      isEntry: true,
      css: ["assets/home-222bbb.css"],
    },
    "src/space/main.tsx": { file: "assets/space-333ccc.js", isEntry: true },
  }),
);
writeFileSync(join(SHELL, "assets", "main-abc123.js"), "console.log('shell')");
writeFileSync(join(SHELL, "assets", "main-def456.css"), "body{}");

const CONTENT = "http://127.0.0.1:7421";
const CONFIG: ServerConfig = { publicUrl: ORIGIN, contentUrl: CONTENT, shellDir: SHELL };

function shellInput(html: string) {
  const m = /<script type="application\/json" id="awiki-shell">([^<]*)<\/script>/.exec(html);
  if (!m) throw new Error("no shell input");
  return JSON.parse(m[1] as string);
}

for (const engine of ENGINES) {
  describe(`reader /p/:id on ${engine.name}`, () => {
    const a = useApp(engine, CONFIG);

    async function owner() {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const { secret } = await a.token(cookie, { name: "agent" });
      return { ...u, cookie, token: secret };
    }
    async function publish(token: string, body: Record<string, unknown>) {
      const res = await a.call("POST", "/api/v1/pages", { token, body });
      expect(res.status).toBe(201);
      return res.json as { page: { id: string; slug: string }; version: { id: string } };
    }

    it("serves the shell to readers with page data and a pass (acceptance 11)", async () => {
      const o = await owner();
      const { page, version } = await publish(o.token, {
        content: "<h1>Hi</h1>",
        title: "Q4 report",
      });
      const res = await a.call("GET", `/p/${page.id}`, { cookie: o.cookie });
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      // Browsers send `Origin: null` on form posts from no-referrer pages; forms need the real origin.
      expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
      expect((await a.call("GET", "/login")).headers.get("Referrer-Policy")).toBe("same-origin");
      const csp = res.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain(`frame-src ${CONTENT}`);
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-inline");
      expect(res.text).toContain('<script type="module" src="/_shell/assets/main-abc123.js">');
      expect(res.text).toContain('<link rel="stylesheet" href="/_shell/assets/main-def456.css">');
      expect(res.text).toContain("<title>Q4 report · agent-wiki</title>");
      expect(res.text).toContain('<meta name="robots" content="noindex">');
      expect(res.text).not.toContain("og:title"); // private

      const input = shellInput(res.text);
      expect(input).toMatchObject({
        page: {
          id: page.id,
          title: "Q4 report",
          address: `awiki://${o.handle}/${page.slug}`,
          visibility: "private",
        },
        version: { id: version.id, number: 1, author: { handle: o.handle } },
        display: { header: "full", toc: "auto", meta: "on" },
      });
      const url = new URL(input.content_url);
      expect(url.origin).toBe(CONTENT);
      const pass = verifyPass(passKey(CONFIG), url.pathname.split("/")[2] as string, a.clock.now());
      expect(pass).toMatchObject({ v: version.id, p: page.id, u: o.user.id });
    });

    it("embeds titles so they can't break out of the script element", async () => {
      const o = await owner();
      const title = `</script><script>alert(1)</script><!-- & \u2028`;
      const { page } = await publish(o.token, { content: "<p>x</p>", title });
      const res = await a.call("GET", `/p/${page.id}`, { cookie: o.cookie });
      expect(res.text).not.toContain("<script>alert(1)");
      expect(res.text).not.toContain("<!--");
      expect(shellInput(res.text).page.title).toBe(title);
      expect(res.text).toContain("<title>&#60;/script&#62;&#60;script&#62;alert(1)");
    });

    it("serves a version by number and 404s unknown ones", async () => {
      const o = await owner();
      const { page, version } = await publish(o.token, { content: "<p>1</p>", title: "Doc" });
      await a.call("POST", `/api/v1/pages/${page.id}/versions`, {
        token: o.token,
        body: { content: "<p>2</p>", base_version: version.id },
      });
      expect(
        shellInput((await a.call("GET", `/p/${page.id}`, { cookie: o.cookie })).text).version
          .number,
      ).toBe(2);
      expect(
        shellInput((await a.call("GET", `/p/${page.id}@1`, { cookie: o.cookie })).text).version.id,
      ).toBe(version.id);
      expect((await a.call("GET", `/p/${page.id}@9`, { cookie: o.cookie })).status).toBe(404);
      expect((await a.call("GET", `/p/${page.id}@latest`, { cookie: o.cookie })).status).toBe(404);
    });

    it("answers non-readers the same way whether or not the page exists (hard rule 9)", async () => {
      const o = await owner();
      const { page } = await publish(o.token, { content: "<p>x</p>", title: "Secret plans" });
      const missing = "pg_0000000000aa";

      const anon = await a.call("GET", `/p/${page.id}`);
      expect(anon.status).toBe(303);
      expect(anon.headers.get("Location")).toBe(
        `/login?next=${encodeURIComponent(`/p/${page.id}`)}`,
      );
      const anonMissing = await a.call("GET", `/p/${missing}`);
      expect(anonMissing.status).toBe(303);
      expect((await a.call("GET", "/p/not-a-page")).status).toBe(303);

      const other = await owner();
      const denied = await a.call("GET", `/p/${page.id}`, { cookie: other.cookie });
      const nothing = await a.call("GET", `/p/${missing}`, { cookie: other.cookie });
      expect(denied.status).toBe(404);
      expect(denied.text).not.toContain("Secret plans");
      // Asking for access is offered either way; only the id they typed differs.
      expect(denied.text).toContain(`action="/p/${page.id}/request-access"`);
      expect(denied.text.replaceAll(page.id, missing)).toBe(nothing.text);
      expect((await a.call("GET", "/p/not-a-page", { cookie: other.cookie })).text).not.toContain(
        "request-access",
      );
      // The login form keeps the version suffix for the redirect back.
      const login = await a.call("GET", `/login?next=${encodeURIComponent(`/p/${page.id}@2`)}`);
      expect(login.text).toContain(`value="/p/${page.id}@2"`);
    });

    it("takes a request for access from the not-found page, telling nobody more (D38)", async () => {
      const o = await owner();
      const { page } = await publish(o.token, { content: "<p>x</p>", title: "Secret plans" });
      const missing = "pg_0000000000ab";
      const other = await owner();
      const post = (id: string, body: string, headers: Record<string, string> = {}) =>
        a.call("POST", `/p/${id}/request-access`, {
          cookie: other.cookie,
          origin: ORIGIN,
          body: body,
          headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
        });
      const form = (id: string) =>
        `ref=${id}%402&scope=edit&message=${encodeURIComponent("Line one\r\n<b>two</b>")}`;

      const real = await post(page.id, form(page.id));
      const none = await post(missing, form(missing));
      expect([real.status, none.status]).toEqual([303, 303]);
      expect(real.headers.get("Location")).toBe(`/p/${page.id}@2?asked=1`);
      expect(none.headers.get("Location")).toBe(`/p/${missing}@2?asked=1`);
      const seen = await Promise.all(
        [page.id, missing].map((id) => a.call("GET", `/p/${id}?asked=1`, { cookie: other.cookie })),
      );
      expect(seen.map((r) => r.status)).toEqual([404, 404]);
      expect(seen[0]?.text).toContain("Request sent");
      expect(seen[0]?.text.replaceAll(page.id, missing)).toBe(seen[1]?.text);

      // The owner has it, as the API would have stored it, and the badge counts it.
      const list = await a.call("GET", `/api/v1/access-requests?page=${page.id}`, {
        cookie: o.cookie,
      });
      expect(list.json.items).toMatchObject([
        { scope: "edit", message: "Line one\n<b>two</b>", requester: { handle: other.handle } },
      ]);
      const shell = await a.call("GET", `/p/${page.id}`, { cookie: o.cookie });
      expect(shellInput(shell.text).share.requests).toBe(1);

      // Bad posts: too long (kept and escaped), another site, signed out.
      const long = await post(page.id, `message=${encodeURIComponent(`<i>${"x".repeat(500)}`)}`);
      expect(long.status).toBe(400);
      expect(long.text).toContain("&#60;i&#62;xxx");
      const foreign = await a.call("POST", `/p/${page.id}/request-access`, {
        cookie: other.cookie,
        origin: "https://evil.example",
        body: "scope=read",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
      expect(foreign.status).toBe(403);
      const anon = await a.call("POST", `/p/${page.id}/request-access`, {
        origin: ORIGIN,
        body: "scope=read",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
      expect(anon.headers.get("Location")).toMatch(/^\/login\?next=/);

      // Someone who can read it by now goes straight to the page.
      const id = list.json.items[0].id;
      await a.call("POST", `/api/v1/access-requests/${id}/approve`, {
        cookie: o.cookie,
        origin: ORIGIN,
      });
      const late = await post(page.id, `ref=${page.id}&scope=read`);
      expect(late.headers.get("Location")).toBe(`/p/${page.id}`);
      expect((await a.call("GET", `/p/${page.id}?asked=1`, { cookie: other.cookie })).status).toBe(
        200,
      );
    });

    it("limits requests from the form together with the API's", async () => {
      const other = await owner();
      let last = { status: 0, text: "" };
      for (let i = 0; i < 31; i++) {
        last = await a.call("POST", "/p/pg_0000000000ac/request-access", {
          cookie: other.cookie,
          origin: ORIGIN,
          body: "scope=read",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        });
      }
      expect(last.status).toBe(429);
      expect(last.text).toContain('role="alert"');
      const api = await a.call("POST", "/api/v1/pages/pg_0000000000ac/access-requests", {
        cookie: other.cookie,
        origin: ORIGIN,
      });
      expect(api.status).toBe(429);
    });

    it("gives the share menu's data only to people who may change sharing", async () => {
      const o = await owner();
      const { page } = await publish(o.token, {
        content: "<p>x</p>",
        title: "Team notes",
        visibility: "internal",
      });
      const mine = shellInput((await a.call("GET", `/p/${page.id}`, { cookie: o.cookie })).text);
      expect(mine.share).toEqual({
        link_edit: false,
        requests: 0,
        owner: { handle: o.handle, display_name: expect.any(String) },
      });

      // A signed-in member can read an internal page but not change its sharing.
      const reader = await owner();
      const theirs = await a.call("GET", `/p/${page.id}`, { cookie: reader.cookie });
      expect(theirs.status).toBe(200);
      expect(shellInput(theirs.text).share).toBeNull();

      await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { visibility: "public", link_edit: true },
      });
      const anon = await a.call("GET", `/p/${page.id}`);
      expect(shellInput(anon.text).share).toBeNull();
      expect(
        shellInput((await a.call("GET", `/p/${page.id}`, { cookie: o.cookie })).text).share
          .link_edit,
      ).toBe(true);
    });

    it("serves the home page to signed-in users and sends others to sign in", async () => {
      const anon = await a.call("GET", "/");
      expect(anon.status).toBe(303);
      expect(anon.headers.get("Location")).toBe("/login?next=%2F");

      const o = await owner();
      const res = await a.call("GET", "/", { cookie: o.cookie });
      expect(res.status).toBe(200);
      expect(res.text).toContain('<script type="module" src="/_shell/assets/home-111aaa.js">');
      expect(res.text).toContain('<link rel="stylesheet" href="/_shell/assets/home-222bbb.css">');
      const csp = res.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("frame-src"); // the home page embeds no content
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const m = /<script type="application\/json" id="awiki-home">([^<]*)<\/script>/.exec(res.text);
      const input = JSON.parse(m?.[1] as string);
      expect(input.me).toMatchObject({ handle: o.handle });
      expect(input.spaces).toEqual([
        {
          name: o.handle,
          title: expect.any(String),
          kind: "personal",
          avatar_url: null,
          can_edit: true,
          can_manage: true,
        },
      ]);
      // Only the viewer's own data: no other user's handle appears.
      const other = await owner();
      expect(res.text).not.toContain(other.handle);
    });

    it("serves space settings to whoever can see the space (D35)", async () => {
      const anon = await a.call("GET", "/spaces/eng/settings");
      expect(anon.status).toBe(303);
      expect(anon.headers.get("Location")).toBe("/login?next=%2Fspaces%2Feng%2Fsettings");

      const o = await owner();
      const viewer = await owner();
      const outsider = await owner();
      const made = await a.call("POST", "/api/v1/spaces", {
        cookie: o.cookie,
        origin: ORIGIN,
        body: { name: "eng", title: "Engineering" },
      });
      expect(made.status).toBe(201);
      await a.call("PUT", `/api/v1/spaces/eng/members/${viewer.handle}`, {
        cookie: o.cookie,
        origin: ORIGIN,
        body: { role: "viewer" },
      });
      const settingsInput = (html: string) =>
        JSON.parse(
          /<script type="application\/json" id="awiki-space">([^<]*)<\/script>/.exec(
            html,
          )?.[1] as string,
        );

      const admin = await a.call("GET", "/spaces/eng/settings", { cookie: o.cookie });
      expect(admin.status).toBe(200);
      expect(admin.text).toContain("/_shell/assets/space-333ccc.js");
      expect(admin.headers.get("X-Frame-Options")).toBe("DENY");
      expect(settingsInput(admin.text)).toMatchObject({
        me: { handle: o.handle },
        space: { name: "eng", title: "Engineering", kind: "team", my_role: "admin" },
        can_manage: true,
      });
      const ro = await a.call("GET", "/spaces/eng/settings", { cookie: viewer.cookie });
      expect(settingsInput(ro.text)).toMatchObject({
        space: { my_role: "viewer" },
        can_manage: false,
      });
      // Outsiders learn nothing, not even the title.
      const hidden = await a.call("GET", "/spaces/eng/settings", { cookie: outsider.cookie });
      expect(hidden.status).toBe(404);
      expect(hidden.text).not.toContain("Engineering");
      expect((await a.call("GET", "/spaces/nope/settings", { cookie: o.cookie })).status).toBe(404);

      // Home lists the team space with its title and the viewer's rights.
      const home = await a.call("GET", "/", { cookie: viewer.cookie });
      const m = /<script type="application\/json" id="awiki-home">([^<]*)<\/script>/.exec(
        home.text,
      );
      expect(JSON.parse(m?.[1] as string).spaces[1]).toEqual({
        name: "eng",
        title: "Engineering",
        kind: "team",
        avatar_url: null,
        can_edit: false,
        can_manage: false,
      });
    });

    it("describes only public pages to link previews (§8.7)", async () => {
      const o = await owner();
      const { page } = await publish(o.token, {
        content: "<p>x</p>",
        title: "Launch notes",
        visibility: "public",
      });
      const res = await a.call("GET", `/p/${page.id}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('<meta property="og:title" content="Launch notes">');
      expect(shellInput(res.text).content_url).toMatch(/^http:\/\/127\.0\.0\.1:7421\/c\//);
    });

    it("shows deleted pages as gone to managers only", async () => {
      const o = await owner();
      const { page } = await publish(o.token, {
        content: "<p>x</p>",
        title: "Old",
        visibility: "internal",
      });
      await a.call("DELETE", `/api/v1/pages/${page.id}`, { token: o.token });
      const gone = await a.call("GET", `/p/${page.id}`, { cookie: o.cookie });
      expect(gone.status).toBe(410);
      expect(gone.text).toContain(`awiki restore ${page.id}`);
      const other = await owner();
      expect((await a.call("GET", `/p/${page.id}`, { cookie: other.cookie })).status).toBe(404);
    });

    it("unlocks password pages through the form", async () => {
      const o = await owner();
      const { page } = await publish(o.token, {
        content: "<p>x</p>",
        title: "Board deck",
        visibility: "password",
        password: "open sesame!",
      });
      const visitor = await owner();
      const locked = await a.call("GET", `/p/${page.id}@1`, { cookie: visitor.cookie });
      expect(locked.status).toBe(403);
      expect(locked.text).toContain(`action="/p/${page.id}/unlock"`);
      expect(locked.text).toContain(`value="${page.id}@1"`);
      expect(locked.text).not.toContain("Board deck");

      const form = (password: string, origin: string | null = ORIGIN, ref = `${page.id}@1`) =>
        a.call("POST", `/p/${page.id}/unlock`, {
          cookie: visitor.cookie,
          origin,
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ password, ref }).toString(),
        });
      const crossSite = await form("open sesame!", "https://evil.example");
      expect(crossSite.status).toBe(403);
      expect(crossSite.headers.get("Set-Cookie")).toBeNull();
      expect((await form("nope")).status).toBe(401);
      // A ref for another page can't redirect elsewhere.
      const ok = await form("open sesame!", ORIGIN, "pg_0000000000aa@1");
      expect(ok.status).toBe(303);
      expect(ok.headers.get("Location")).toBe(`/p/${page.id}`);
      const okRef = await form("open sesame!");
      expect(okRef.headers.get("Location")).toBe(`/p/${page.id}@1`);
      const unlock = (okRef.headers.get("Set-Cookie") ?? "").split(";")[0] as string;
      expect(unlock).toMatch(new RegExp(`^awiki_unlock_${page.id}=`));
      const open = await a.call("GET", `/p/${page.id}@1`, {
        cookie: `${visitor.cookie}; ${unlock}`,
      });
      expect(open.status).toBe(200);
      expect(shellInput(open.text).page.title).toBe("Board deck");
    });

    it("never echoes a malformed page id from the unlock form", async () => {
      const visitor = await owner();
      const res = await a.call(
        "POST",
        `/p/${encodeURIComponent('"><a href="https://evil.example">x</a>')}/unlock`,
        {
          cookie: visitor.cookie,
          origin: ORIGIN,
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "password=",
        },
      );
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("evil.example");
    });

    it("shares the wrong-password limit with the API", async () => {
      const o = await owner();
      const { page } = await publish(o.token, {
        content: "<p>x</p>",
        visibility: "password",
        password: "open sesame!",
      });
      const visitor = await owner();
      for (let i = 0; i < 10; i++) {
        await a.call("POST", `/api/v1/pages/${page.id}/unlock`, {
          token: visitor.token,
          body: { password: "nope" },
        });
      }
      const res = await a.call("POST", `/p/${page.id}/unlock`, {
        cookie: visitor.cookie,
        origin: ORIGIN,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password: "open sesame!" }).toString(),
      });
      expect(res.status).toBe(429);
    });

    it("serves built shell assets, immutable, and nothing else", async () => {
      const js = await a.call("GET", "/_shell/assets/main-abc123.js");
      expect(js.status).toBe(200);
      expect(js.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
      expect(js.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(
        (await a.call("GET", "/_shell/assets/main-def456.css")).headers.get("Content-Type"),
      ).toMatch(/^text\/css/);
      expect((await a.call("GET", "/_shell/assets/missing.js")).status).toBe(404);
      expect((await a.call("GET", "/_shell/assets/..%2F.vite%2Fmanifest.json")).status).toBe(404);
      expect((await a.call("GET", "/_shell/assets/main-abc123.ts")).status).toBe(404);
    });
  });
}

describe("reader once the shell is built", () => {
  const dir = mkdtempSync(join(tmpdir(), "awiki-shell-late-"));
  const a = useApp(ENGINES[0] as (typeof ENGINES)[number], {
    publicUrl: ORIGIN,
    contentUrl: CONTENT,
    shellDir: dir,
  });
  it("picks up a build made after the first request", async () => {
    const u = await a.user();
    const cookie = await a.signIn(u.handle);
    const { secret } = await a.token(cookie, { name: "t" });
    const { json } = await a.call("POST", "/api/v1/pages", {
      token: secret,
      body: { content: "<p>x</p>" },
    });
    expect((await a.call("GET", `/p/${json.page.id}`, { cookie })).status).toBe(503);
    mkdirSync(join(dir, ".vite"));
    writeFileSync(
      join(dir, ".vite", "manifest.json"),
      JSON.stringify({ "src/shell/main.tsx": { file: "assets/main-late.js", isEntry: true } }),
    );
    const res = await a.call("GET", `/p/${json.page.id}`, { cookie });
    expect(res.status).toBe(200);
    expect(res.text).toContain("/_shell/assets/main-late.js");
  });
});

describe("reader without a shell build", () => {
  const a = useApp(ENGINES[0] as (typeof ENGINES)[number], {
    publicUrl: ORIGIN,
    contentUrl: CONTENT,
    shellDir: join(SHELL, "missing"),
  });
  it("says the reader isn't built", async () => {
    const u = await a.user();
    const cookie = await a.signIn(u.handle);
    const { secret } = await a.token(cookie, { name: "t" });
    const { json } = await a.call("POST", "/api/v1/pages", {
      token: secret,
      body: { content: "<p>x</p>" },
    });
    const res = await a.call("GET", `/p/${json.page.id}`, { cookie });
    expect(res.status).toBe(503);
    expect(res.text).toContain("pnpm build");
  });
});

describe("cssOf", () => {
  it("collects stylesheets from imported chunks, once each, imports first", () => {
    // What Vite wrote when home.css was shared by the home and account entries.
    const m = {
      "_home.js": { file: "assets/home.js", imports: ["_rt.js"], css: ["assets/home.css"] },
      "_rt.js": { file: "assets/rt.js" },
      "src/account/main.tsx": {
        file: "assets/a.js",
        imports: ["_rt.js", "_home.js"],
        css: ["assets/account.css"],
      },
      "src/home/main.tsx": { file: "assets/h.js", imports: ["_rt.js", "_home.js"] },
      "_loop.js": { imports: ["_loop.js"], css: ["assets/loop.css"] },
    };
    expect(cssOf(m, "src/home/main.tsx")).toEqual(["assets/home.css"]);
    expect(cssOf(m, "src/account/main.tsx")).toEqual(["assets/home.css", "assets/account.css"]);
    expect(cssOf(m, "_loop.js")).toEqual(["assets/loop.css"]);
    expect(cssOf(m, "missing")).toEqual([]);
  });
});
