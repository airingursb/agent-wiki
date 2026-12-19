import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

const HTML = (title: string, body = "<h1>Numbers</h1><p>42</p>") =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

for (const engine of ENGINES) {
  describe(`pages on ${engine.name}`, () => {
    const a = useApp(engine);

    async function owner() {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const { secret } = await a.token(cookie, { name: "agent" });
      return { ...u, cookie, token: secret };
    }
    async function create(
      token: string,
      body: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) {
      return a.call("POST", "/api/v1/pages", { token, body, headers });
    }
    async function publish(
      token: string,
      pageId: string,
      body: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) {
      return a.call("POST", `/api/v1/pages/${pageId}/versions`, { token, body, headers });
    }

    it("creates a page with an address, URL, v1 and provenance (acceptance 3)", async () => {
      const o = await owner();
      const res = await create(o.token, {
        content: HTML("Q4 latency report"),
        provenance: {
          client: "awiki/0.1.0",
          source: "reports/q4.html",
          git: { commit: "9c0eea7", dirty: false },
          agent: { name: "claude-code", session: "s1" },
        },
      });
      expect(res.status).toBe(201);
      const { page, version, unchanged } = res.json;
      expect(unchanged).toBe(false);
      expect(page).toMatchObject({
        slug: "q4-latency-report",
        address: `awiki://${o.handle}/q4-latency-report`,
        url: `${ORIGIN}/p/${page.id}`,
        title: "Q4 latency report",
        kind: "html",
        visibility: "private",
        owner: { handle: o.handle },
        live: { id: version.id, number: 1 },
        permissions: { read: true, edit: true, manage: true },
        display: { header: "full", toc: "auto", comments: "on", present: "auto", meta: "on" },
      });
      expect(page.id).toMatch(/^pg_/);
      expect(version).toMatchObject({
        number: 1,
        base: null,
        forced: false,
        author: { handle: o.handle },
      });
      expect(version.provenance).toMatchObject({
        client: "awiki/0.1.0",
        source: "reports/q4.html",
        git: { commit: "9c0eea7", dirty: false },
        agent: { session: "s1" },
        via: "cli",
        forced: false,
      });
      const events = await a
        .ctx()
        .q.selectFrom("events")
        .select(["type", "page_id"])
        .where("page_id", "=", page.id)
        .execute();
      expect(events.map((e) => e.type)).toEqual(["page.created"]);
    });

    it("detects kinds and falls back for titles", async () => {
      const o = await owner();
      const md = await create(o.token, {
        content: "# Weekly notes\n\nhi\n",
        provenance: { source: "notes/week.md" },
      });
      expect(md.json.page).toMatchObject({ kind: "md", title: "Weekly notes" });
      const slides = await create(o.token, {
        content:
          '<section class="slide"><h1>A</h1></section><section class="slide"><h1>B</h1></section>',
      });
      expect(slides.json.page.kind).toBe("slides");
      const untitled = await create(o.token, {
        content: "<p>no heading</p>",
        provenance: { source: "out/draft-3.html" },
      });
      expect(untitled.json.page.title).toBe("draft-3");
      const bare = await create(o.token, { content: "<p>x</p>" });
      expect(bare.json.page).toMatchObject({ title: "Untitled", slug: "untitled" });
      expect((await create(o.token, { content: "<p>x</p>" })).json.page.slug).toBe("untitled-2");
      expect((await create(o.token, { content: "<p>x</p>", kind: "slides" })).status).toBe(400);
      expect((await create(o.token, { content: "{}", kind: "app" })).status).toBe(400);
    });

    it("validates input, size, auth and scopes", async () => {
      const o = await owner();
      expect((await a.call("POST", "/api/v1/pages", { body: { content: "x" } })).status).toBe(401);
      expect((await create(o.token, {})).json.error.details).toEqual({
        field: "content",
        reason: "missing",
      });
      expect((await create(o.token, { content: "x", slug: "Bad Slug" })).status).toBe(400);
      expect(
        (await create(o.token, { content: "x", provenance: { git: { commit: "XYZ" } } })).status,
      ).toBe(400);
      const big = await create(o.token, { content: "a".repeat(10 * 1024 * 1024 + 1) });
      expect(big.status).toBe(413);
      expect(big.json.error.details).toMatchObject({ limit: 10 * 1024 * 1024 });
      const ro = await a.token(o.cookie, { name: "ro", scopes: ["read"] });
      const denied = await create(ro.secret, { content: "x" });
      expect(denied.status).toBe(403);
      expect(denied.json.error.details).toMatchObject({ need: "write", reason: "scope" });
      const other = await owner();
      expect((await create(o.token, { content: "x", space: other.handle })).status).toBe(403);
      expect((await create(o.token, { content: "x", space: "no-such-space" })).status).toBe(404);
      expect((await create(o.token, { content: "x", visibility: "password" })).status).toBe(400);
    });

    it("handles slug conflicts and aliases (D13)", async () => {
      const o = await owner();
      const first = (await create(o.token, { content: "x", slug: "report" })).json.page;
      const taken = await create(o.token, { content: "y", slug: "report" });
      expect(taken.status).toBe(409);
      expect(taken.json.error.details).toMatchObject({
        reason: "slug_taken",
        page: { id: first.id },
      });
      // Rename leaves an alias; a derived slug skips it, an explicit one takes it over.
      const mv = await a.call("PATCH", `/api/v1/pages/${first.id}`, {
        token: o.token,
        body: { slug: "report-v2" },
      });
      expect(mv.status).toBe(200);
      expect((await create(o.token, { content: "z", title: "Report" })).json.page.slug).toBe(
        "report-2",
      );
      const takeover = await create(o.token, { content: "z", slug: "report" });
      expect(takeover.status).toBe(201);
      const resolved = await a.call(
        "GET",
        `/api/v1/resolve?ref=${encodeURIComponent(`awiki://${o.handle}/report`)}`,
        { token: o.token },
      );
      expect(resolved.json.page.id).toBe(takeover.json.page.id);
      const aliases = await a
        .ctx()
        .q.selectFrom("page_aliases")
        .select("page_id")
        .where("slug", "=", "report")
        .where("page_id", "=", first.id)
        .execute();
      expect(aliases).toEqual([]);
    });

    it("republishes safely: unchanged, base, stale base, force (acceptance 4–6)", async () => {
      const o = await owner();
      const { page, version: v1 } = (
        await create(o.token, { content: HTML("Doc"), provenance: { source: "doc.html" } })
      ).json;

      const same = await publish(o.token, page.id, {
        content: HTML("Doc"),
        base_version: v1.id,
        note: "again",
      });
      expect(same.status).toBe(200);
      expect(same.json).toMatchObject({ unchanged: true, version: { id: v1.id, number: 1 } });

      const v2 = await publish(o.token, page.id, {
        content: HTML("Doc", "<p>v2</p>"),
        base_version: v1.id,
        provenance: { source: "doc.html" },
      });
      expect(v2.status).toBe(201);
      expect(v2.json.version).toMatchObject({
        number: 2,
        base: { id: v1.id, number: 1 },
        title: "Doc",
      });
      expect(v2.json.page.live).toEqual({ id: v2.json.version.id, number: 2 });

      const stale = await publish(o.token, page.id, {
        content: HTML("Doc", "<p>mine</p>"),
        base_version: v1.id,
      });
      expect(stale.status).toBe(409);
      expect(stale.json.error).toMatchObject({
        code: "conflict",
        message: `${page.id} changed since v1: the live version is v2.`,
        next: [`awiki pull ${page.id}`, `awiki diff ${page.id} --from 1 --to 2`],
        details: {
          reason: "stale_base",
          base: { id: v1.id, number: 1 },
          live: { id: v2.json.version.id, number: 2, author: o.user.id },
        },
      });

      const neither = await publish(o.token, page.id, { content: "x" });
      expect(neither.status).toBe(400);
      expect(neither.json.error.details).toEqual({ field: "base_version", reason: "missing" });

      const forced = await publish(o.token, page.id, {
        content: HTML("Doc", "<p>mine</p>"),
        base_version: v1.id,
        force: true,
      });
      expect(forced.status).toBe(201);
      expect(forced.json.version).toMatchObject({ number: 3, forced: true, base: { number: 1 } });
      expect(forced.json.version.provenance.forced).toBe(true);
      const retitled = await publish(o.token, page.id, {
        content: HTML("Doc", "<p>mine</p>"),
        title: "New title",
        base_version: forced.json.version.id,
      });
      expect(retitled.json).toMatchObject({
        unchanged: false,
        version: { number: 4, title: "New title" },
        page: { title: "New title" },
      });
    });

    it("keeps numbers gap-free under 20 concurrent publishes (acceptance 7)", async () => {
      const o = await owner();
      const { page, version: v1 } = (await create(o.token, { content: "<p>0</p>" })).json;
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          publish(o.token, page.id, { content: `<p>${i + 1}</p>`, base_version: v1.id }),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 201).length).toBe(1);
      expect(statuses.filter((s) => s === 409).length).toBe(19);
      const versions = await a.call("GET", `/api/v1/pages/${page.id}/versions`, { token: o.token });
      expect(versions.json.items.map((v: { number: number }) => v.number)).toEqual([2, 1]);
    }, 20_000);

    it("enforces visibility, grants and edit rights (acceptance 8–9)", async () => {
      const o = await owner();
      const bob = await owner();
      const visitor = await a.user({ role: "visitor" });
      const visitorCookie = await a.signIn(visitor.handle);
      const page = (await create(o.token, { content: HTML("Private") })).json.page;
      const get = (auth: { token?: string; cookie?: string }) =>
        a.call("GET", `/api/v1/pages/${page.id}`, auth);

      expect((await get({ token: bob.token })).status).toBe(404);
      const grant = await a.call("PUT", `/api/v1/pages/${page.id}/grants/${bob.handle}`, {
        token: o.token,
        body: { scope: "read" },
      });
      expect(grant.status).toBe(200);
      expect(grant.json).toMatchObject({
        page_id: page.id,
        user: { handle: bob.handle },
        scope: "read",
        granted_by: { handle: o.handle },
      });
      expect((await get({ token: bob.token })).status).toBe(200);
      const live = (await get({ token: bob.token })).json.version;
      expect(live.provenance).toBeUndefined(); // not a manager, not the author

      const bobPublish = await publish(bob.token, page.id, {
        content: "<p>bob</p>",
        base_version: live.id,
      });
      expect(bobPublish.status).toBe(403);
      expect(bobPublish.json.error.details).toEqual({ need: "edit" });
      await a.call("PUT", `/api/v1/pages/${page.id}/grants/${bob.handle}`, {
        token: o.token,
        body: { scope: "edit" },
      });
      expect(
        (await publish(bob.token, page.id, { content: "<p>bob</p>", base_version: live.id }))
          .status,
      ).toBe(201);
      // Edit is not manage.
      const share = await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: bob.token,
        body: { visibility: "public" },
      });
      expect(share.status).toBe(403);
      expect(share.json.error.details).toEqual({ need: "manage" });
      expect(
        (await a.call("GET", `/api/v1/pages/${page.id}/grants`, { token: bob.token })).status,
      ).toBe(403);

      await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { visibility: "internal" },
      });
      const fresh = await owner();
      expect((await get({ token: fresh.token })).status).toBe(200);
      expect((await get({ cookie: visitorCookie })).status).toBe(404);
      expect((await get({})).status).toBe(404);

      await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { visibility: "public" },
      });
      expect((await get({})).status).toBe(200);

      const pw = await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { visibility: "password", password: "hunter2hunter2" },
      });
      expect(pw.json.visibility).toBe("password");
      const locked = await get({ token: fresh.token });
      expect(locked.status).toBe(403);
      expect(locked.json.error.details).toEqual({ need: "read", reason: "password_required" });
      const back = await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { visibility: "private" },
      });
      expect(back.json.visibility).toBe("private");
      const row = await a
        .ctx()
        .q.selectFrom("pages")
        .select("password_hash")
        .where("id", "=", page.id)
        .executeTakeFirstOrThrow();
      expect(row.password_hash).toBeNull();

      expect(
        (
          await a.call("DELETE", `/api/v1/pages/${page.id}/grants/${bob.handle}`, {
            token: o.token,
          })
        ).status,
      ).toBe(204);
      expect(
        (
          await a.call("DELETE", `/api/v1/pages/${page.id}/grants/${bob.handle}`, {
            token: o.token,
          })
        ).status,
      ).toBe(204);
      expect((await get({ token: bob.token })).status).toBe(404);
      expect(
        (
          await a.call("PUT", `/api/v1/pages/${page.id}/grants/nobody-at-all`, {
            token: o.token,
            body: { scope: "read" },
          })
        ).status,
      ).toBe(404);
      const noShare = await a.token(o.cookie, { name: "ns", scopes: ["read", "write"] });
      const scoped = await a.call("PUT", `/api/v1/pages/${page.id}/grants/${bob.handle}`, {
        token: noShare.secret,
        body: { scope: "read" },
      });
      expect(scoped.json.error.details).toEqual({ need: "share", reason: "scope" });
    });

    it("lists only readable pages, paged, filtered (acceptance 10)", async () => {
      const o = await owner();
      const other = await owner();
      const mine: string[] = [];
      for (let i = 0; i < 5; i++) {
        a.clock.advance(1);
        mine.push(
          (await create(o.token, { content: `<p>${i}</p>`, title: `Alpha ${i}` })).json.page.id,
        );
      }
      await create(other.token, { content: "<p>secret</p>", title: "Alpha secret" });
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = `/api/v1/pages?owner=me&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
        const res = await a.call("GET", q, { token: o.token });
        expect(res.json.items.length).toBeLessThanOrEqual(2);
        seen.push(...res.json.items.map((p: { id: string }) => p.id));
        cursor = res.json.next_cursor;
      } while (cursor);
      expect(seen).toEqual([...mine].reverse());
      const search = await a.call("GET", "/api/v1/pages?q=alpha&limit=200", { token: o.token });
      expect(
        search.json.items.every((p: { owner: { handle: string } }) => p.owner.handle === o.handle),
      ).toBe(true);
      const bySlug = await a.call("GET", "/api/v1/pages?q=alpha-3", { token: o.token });
      expect(bySlug.json.items.map((p: { title: string }) => p.title)).toEqual(["Alpha 3"]);
      expect(
        (await a.call("GET", `/api/v1/pages?space=${other.handle}`, { token: o.token })).json.items,
      ).toEqual([]);
      expect((await a.call("GET", "/api/v1/pages?kind=nope", { token: o.token })).status).toBe(400);
      expect((await a.call("GET", "/api/v1/pages?owner=me")).json.items).toEqual([]);
    });

    it("serves versions, content, renditions and diffs (acceptance 12–13)", async () => {
      const o = await owner();
      const body1 = "# Report\n\n## Numbers\n\n42\n\n## Notes\n\nnone\n";
      const body2 = "# Report\n\n## Numbers\n\n43\n\n## Notes\n\nnone\n";
      const { page, version: v1 } = (await create(o.token, { content: body1, kind: "md" })).json;
      const v2 = (await publish(o.token, page.id, { content: body2, base_version: v1.id })).json
        .version;

      const g = await a.call("GET", `/api/v1/pages/${page.id}`, { token: o.token });
      expect(g.headers.get("Cache-Control")).toBe("no-store");
      expect(g.json.version.number).toBe(2);
      const g1 = await a.call("GET", `/api/v1/pages/${page.id}?version=v1`, { token: o.token });
      expect(g1.headers.get("Cache-Control")).toMatch(/immutable/);
      expect(g1.json.version.id).toBe(v1.id);
      expect(
        (await a.call("GET", `/api/v1/pages/${page.id}?version=9`, { token: o.token })).status,
      ).toBe(404);
      expect(
        (await a.call("GET", `/api/v1/pages/${page.id}?version=latest`, { token: o.token })).status,
      ).toBe(400);

      const content = await a.call("GET", `/api/v1/pages/${page.id}/content?version=1`, {
        token: o.token,
      });
      expect(content.text).toBe(body1);
      expect(content.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
      expect(content.headers.get("Content-Disposition")).toMatch(/^attachment/);
      expect(content.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(content.headers.get("X-Awiki-Version")).toBe(v1.id);
      expect(content.headers.get("X-Awiki-Version-Number")).toBe("1");
      expect(content.headers.get("ETag")).toBe(`"${v1.sha256}"`);

      const r = await a.call("GET", `/api/v1/pages/${page.id}/rendition`, { token: o.token });
      expect(r.json).toMatchObject({
        version: { number: 2 },
        title: "Report",
        renderer: expect.stringMatching(/^core@/),
      });
      expect(r.json.markdown).toContain("43");
      const sec = await a.call("GET", `/api/v1/pages/${page.id}/rendition?section=numbers`, {
        token: o.token,
      });
      expect(sec.json.markdown).toContain("43");
      expect(sec.json.markdown).not.toContain("none");
      expect(
        (
          await a.call("GET", `/api/v1/pages/${page.id}/rendition?section=Missing`, {
            token: o.token,
          })
        ).status,
      ).toBe(404);
      const data = await a.call("GET", `/api/v1/pages/${page.id}/rendition?format=data`, {
        token: o.token,
      });
      expect(data.json.markdown).toBe("");

      const d = await a.call("GET", `/api/v1/pages/${page.id}/diff?from=1&to=2`, {
        token: o.token,
      });
      expect(d.json).toMatchObject({
        from: { number: 1 },
        to: { number: 2 },
        mode: "text",
        identical: false,
      });
      expect(d.json.unified).toContain("-42");
      expect(d.json.unified).toContain("+43");
      const same = await a.call("GET", `/api/v1/pages/${page.id}/diff?from=v2&mode=markdown`, {
        token: o.token,
      });
      expect(same.json).toMatchObject({ identical: true, unified: "", to: { id: v2.id } });
      expect(
        (await a.call("GET", `/api/v1/pages/${page.id}/diff`, { token: o.token })).status,
      ).toBe(400);
      expect(
        (await a.call("GET", `/api/v1/pages/${page.id}/diff?from=1&mode=html`, { token: o.token }))
          .status,
      ).toBe(400);

      const list = await a.call("GET", `/api/v1/pages/${page.id}/versions?limit=1`, {
        token: o.token,
      });
      expect(list.json.items.map((v: { number: number }) => v.number)).toEqual([2]);
      const next = await a.call(
        "GET",
        `/api/v1/pages/${page.id}/versions?limit=1&cursor=${list.json.next_cursor}`,
        { token: o.token },
      );
      expect(next.json).toMatchObject({ items: [{ number: 1 }], next_cursor: null });
    });

    it("resolves every selector form and follows aliases", async () => {
      const o = await owner();
      const { page, version: v1 } = (
        await create(o.token, { content: "<p>1</p>", slug: "old-name" })
      ).json;
      await publish(o.token, page.id, { content: "<p>2</p>", base_version: v1.id });
      const r = (ref: string) =>
        a.call("GET", `/api/v1/resolve?ref=${encodeURIComponent(ref)}`, { token: o.token });
      expect((await r(page.id)).json).toMatchObject({
        page: { id: page.id },
        version: { number: 2 },
        via_alias: false,
      });
      expect((await r(`${page.id}@1`)).json.version).toEqual({ id: v1.id, number: 1 });
      expect((await r(`${page.id}@${v1.id}`)).json.version.number).toBe(1);
      expect((await r(`awiki://${o.handle}/old-name@1`)).json.version.number).toBe(1);
      expect((await r(`${ORIGIN}/p/${page.id}`)).json.page.id).toBe(page.id);
      expect((await r(`/p/${page.id}@2`)).json.version.number).toBe(2);
      await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { slug: "new-name" },
      });
      expect((await r(`awiki://${o.handle}/old-name`)).json).toMatchObject({
        page: { id: page.id, slug: "new-name" },
        via_alias: true,
      });
      expect((await r("./report.html")).status).toBe(400);
      expect((await r(`awiki://${o.handle}/missing`)).status).toBe(404);
      const stranger = await owner();
      expect(
        (await a.call("GET", `/api/v1/resolve?ref=${page.id}`, { token: stranger.token })).status,
      ).toBe(404);
    });

    it("moves, deletes and restores (acceptance 14)", async () => {
      const o = await owner();
      const other = await owner();
      const { page } = (
        await create(o.token, { content: "<p>x</p>", slug: "to-delete", visibility: "internal" })
      ).json;
      const del = await a.call("DELETE", `/api/v1/pages/${page.id}`, { token: o.token });
      expect(del.status).toBe(200);
      expect(del.json.deleted_at).toBe(a.clock.t);
      const gone = await a.call("GET", `/api/v1/pages/${page.id}`, { token: o.token });
      expect(gone.status).toBe(410);
      expect(gone.json.error).toMatchObject({
        code: "gone",
        next: [`awiki restore ${page.id}`],
        details: { deleted_at: a.clock.t, purge_at: a.clock.t + 30 * 86400_000 },
      });
      expect((await a.call("GET", `/api/v1/pages/${page.id}`, { token: other.token })).status).toBe(
        404,
      );
      expect(
        (await a.call("GET", "/api/v1/pages?owner=me", { token: o.token })).json.items.map(
          (p: { id: string }) => p.id,
        ),
      ).not.toContain(page.id);
      expect(
        (await a.call("POST", `/api/v1/pages/${page.id}/restore`, { token: other.token })).status,
      ).toBe(404);
      const restored = await a.call("POST", `/api/v1/pages/${page.id}/restore`, { token: o.token });
      expect(restored.status).toBe(200);
      expect(restored.json.deleted_at).toBeNull();
      expect(
        (await a.call("POST", `/api/v1/pages/${page.id}/restore`, { token: o.token })).status,
      ).toBe(200);
      expect((await a.call("GET", `/api/v1/pages/${page.id}`, { token: other.token })).status).toBe(
        200,
      );

      const team = await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { space: other.handle },
      });
      expect(team.status).toBe(403);
      const display = await a.call("PATCH", `/api/v1/pages/${page.id}`, {
        token: o.token,
        body: { display: { toc: "off", header: "float" } },
      });
      expect(display.json.display).toMatchObject({ toc: "off", header: "float", meta: "on" });
      expect(
        (
          await a.call("PATCH", `/api/v1/pages/${page.id}`, {
            token: o.token,
            body: { display: { toc: "sometimes" } },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await a.call("PATCH", `/api/v1/pages/${page.id}`, {
            token: o.token,
            body: { title: "x" },
          })
        ).status,
      ).toBe(400);
      expect(
        (await a.call("PATCH", `/api/v1/pages/${page.id}`, { token: o.token, body: {} })).status,
      ).toBe(400);
      const types = await a
        .ctx()
        .q.selectFrom("events")
        .select("type")
        .where("page_id", "=", page.id)
        .orderBy("seq")
        .execute();
      expect(types.map((e) => e.type)).toEqual([
        "page.created",
        "page.deleted",
        "page.restored",
        "page.updated",
      ]);
    });

    it("replays writes with the same Idempotency-Key (§9.4)", async () => {
      const o = await owner();
      const key = { "Idempotency-Key": "k-1" };
      const first = await create(o.token, { content: "<p>once</p>", title: "Once" }, key);
      const again = await create(o.token, { content: "<p>once</p>", title: "Once" }, key);
      expect(again.status).toBe(201);
      expect(again.headers.get("Idempotent-Replayed")).toBe("true");
      expect(again.json.page.id).toBe(first.json.page.id);
      const differs = await create(o.token, { content: "<p>twice</p>" }, key);
      expect(differs.status).toBe(422);
      expect(differs.json.error).toMatchObject({
        code: "idempotency_key_reused",
        details: { key: "k-1" },
      });
      const count = await a.call("GET", "/api/v1/pages?owner=me&q=once", { token: o.token });
      expect(count.json.items.length).toBe(1);

      const v1 = first.json.version.id;
      const pk = { "Idempotency-Key": "pub-1" };
      const p1 = await publish(
        o.token,
        first.json.page.id,
        { content: "<p>v2</p>", base_version: v1 },
        pk,
      );
      const p2 = await publish(
        o.token,
        first.json.page.id,
        { content: "<p>v2</p>", base_version: v1 },
        pk,
      );
      expect(p1.status).toBe(201);
      expect(p2.status).toBe(201);
      expect(p2.json.version.id).toBe(p1.json.version.id);
      // The same key and body for another page is a different request.
      const otherPage = (await create(o.token, { content: "<p>o</p>" })).json;
      const cross = await publish(
        o.token,
        otherPage.page.id,
        { content: "<p>v2</p>", base_version: v1 },
        pk,
      );
      expect(cross.status).toBe(422);
      expect((await create(o.token, { content: "x" }, { "Idempotency-Key": "" })).status).toBe(400);
      // Another token of the same user never replays this response.
      const other = await a.token(o.cookie, { name: "other" });
      const elsewhere = await create(other.secret, { content: "<p>once</p>", title: "Once" }, key);
      expect(elsewhere.status).toBe(422);
      expect(elsewhere.headers.get("Idempotent-Replayed")).toBeNull();
    });

    it("replays the winner when a keyed retry races it into a domain error", async () => {
      const o = await owner();
      const key = { "Idempotency-Key": "race-1" };
      const body = { content: "<p>r</p>", slug: "raced" };
      const [x, y] = await Promise.all([create(o.token, body, key), create(o.token, body, key)]);
      expect([x.status, y.status]).toEqual([201, 201]);
      expect(x.json.page.id).toBe(y.json.page.id);
    });
  });
}
