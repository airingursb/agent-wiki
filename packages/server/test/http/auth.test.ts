import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../../src/index.js";
import { ENGINES } from "../store/harness.js";
import { cookieFrom, ORIGIN, useApp } from "./app.js";

describe("password hashing", () => {
  it("round-trips and rejects wrong or malformed hashes", async () => {
    const h = await hashPassword("s3cret");
    expect(h).toMatch(/^scrypt\$15\$8\$1\$[\w-]+\$[\w-]+$/);
    expect(await hashPassword("s3cret")).not.toBe(h); // salted
    expect(await verifyPassword("s3cret", h)).toBe(true);
    expect(await verifyPassword("s3cret ", h)).toBe(false);
    expect(await verifyPassword("s3cret", null)).toBe(false);
    expect(await verifyPassword("s3cret", "plain")).toBe(false);
    expect(await verifyPassword("s3cret", h.replace("scrypt$15", "scrypt$30"))).toBe(false);
  });
});

for (const engine of ENGINES) {
  describe(`sign-in and sessions on ${engine.name}`, () => {
    const a = useApp(engine);

    it("is anonymous without credentials", async () => {
      const res = await a.call("GET", "/api/v1/me");
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ kind: "anonymous" });
    });

    it("signs in with a password and sets an HttpOnly, SameSite=Lax cookie", async () => {
      const u = await a.user();
      const bad = await a.call("POST", "/api/v1/auth/login", {
        body: { handle: u.handle, password: "nope" },
      });
      expect(bad.status).toBe(401);
      expect(bad.json.error).toMatchObject({
        code: "unauthenticated",
        details: { reason: "invalid" },
      });
      const unknown = await a.call("POST", "/api/v1/auth/login", {
        body: { handle: "nobody-here", password: "x" },
      });
      expect(unknown.status).toBe(401);

      const res = await a.call("POST", "/api/v1/auth/login", {
        body: { handle: u.handle, password: u.password },
      });
      expect(res.status).toBe(200);
      const setCookie = res.headers.get("set-cookie") ?? "";
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Lax/i);
      expect(setCookie).not.toMatch(/Secure/i); // http dev origin
      expect(res.json).toMatchObject({
        kind: "user",
        user: { id: u.user.id, handle: u.handle },
        role: "member",
        via: "session",
        scopes: ["read", "write", "comment", "share", "tokens", "admin"],
        personal_space: { id: u.space.id, name: u.handle },
      });
      const me = await a.call("GET", "/api/v1/me", { cookie: cookieFrom(res.headers) });
      expect(me.json).toMatchObject({ kind: "user", user: { handle: u.handle }, via: "session" });
    });

    it("rejects malformed bodies with invalid_argument", async () => {
      for (const body of [
        "",
        "nope",
        "[]",
        JSON.stringify({ handle: "x" }),
        JSON.stringify({ handle: 1, password: "p" }),
      ]) {
        const res = await a.call("POST", "/api/v1/auth/login", {
          body,
          headers: { "Content-Type": "application/json" },
        });
        expect(res.status).toBe(400);
        expect(res.json.error.code).toBe("invalid_argument");
      }
    });

    it("ignores the cookie on cross-site writes (CSRF) and logs out same-site", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const noOrigin = await a.call("POST", "/api/v1/auth/logout", { cookie });
      expect(noOrigin.status).toBe(401);
      expect(noOrigin.json.error.message).toMatch(/come from this site/);
      const evil = await a.call("POST", "/api/v1/auth/logout", {
        cookie,
        origin: "https://evil.example",
      });
      expect(evil.status).toBe(401);
      // Reads don't need Origin.
      expect((await a.call("GET", "/api/v1/me", { cookie })).json.kind).toBe("user");

      const out = await a.call("POST", "/api/v1/auth/logout", { cookie, origin: ORIGIN });
      expect(out.status).toBe(204);
      expect((await a.call("GET", "/api/v1/me", { cookie })).json).toEqual({ kind: "anonymous" });
    });

    it("rotates the session on sign-in", async () => {
      const u = await a.user();
      const first = await a.signIn(u.handle);
      const res = await a.call("POST", "/api/v1/auth/login", {
        body: { handle: u.handle, password: u.password },
        cookie: first,
        origin: ORIGIN,
      });
      const second = cookieFrom(res.headers);
      expect(second).not.toBe(first);
      expect((await a.call("GET", "/api/v1/me", { cookie: first })).json.kind).toBe("anonymous");
      expect((await a.call("GET", "/api/v1/me", { cookie: second })).json.kind).toBe("user");
    });

    it("expires sessions after 30 days without use", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      a.clock.advance(20 * 24 * 3600 * 1000);
      expect((await a.call("GET", "/api/v1/me", { cookie })).json.kind).toBe("user"); // slides
      a.clock.advance(20 * 24 * 3600 * 1000);
      expect((await a.call("GET", "/api/v1/me", { cookie })).json.kind).toBe("user");
      a.clock.advance(31 * 24 * 3600 * 1000);
      expect((await a.call("GET", "/api/v1/me", { cookie })).json.kind).toBe("anonymous");
    });

    it("re-sends the cookie when the session slides, so the browser keeps it", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const fresh = await a.call("GET", "/api/v1/me", { cookie });
      expect(fresh.headers.get("set-cookie")).toBeNull();
      a.clock.advance(2 * 3600 * 1000);
      const slid = await a.call("GET", "/api/v1/me", { cookie });
      const set = slid.headers.get("set-cookie") ?? "";
      expect(set).toContain(cookie);
      expect(set).toMatch(/Max-Age=2592000/);
      expect(set).toMatch(/HttpOnly/i);
    });

    it("rate-limits failed sign-ins per handle", async () => {
      const u = await a.user();
      for (let i = 0; i < 10; i++) {
        expect(
          (
            await a.call("POST", "/api/v1/auth/login", {
              body: { handle: u.handle, password: "x" },
            })
          ).status,
        ).toBe(401);
      }
      const limited = await a.call("POST", "/api/v1/auth/login", {
        body: { handle: u.handle, password: u.password },
      });
      expect(limited.status).toBe(429);
      expect(limited.json.error).toMatchObject({ code: "rate_limited", retryable: true });
      expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
      a.clock.advance(15 * 60 * 1000);
      expect(
        (
          await a.call("POST", "/api/v1/auth/login", {
            body: { handle: u.handle, password: u.password },
          })
        ).status,
      ).toBe(200);
    });
  });

  describe(`secure cookies on ${engine.name}`, () => {
    const a = useApp(engine, {
      publicUrl: "https://wiki.example.com",
      contentUrl: "https://wiki-content.example.net",
    });
    it("marks the cookie Secure on https", async () => {
      const u = await a.user();
      const res = await a.call("POST", "/api/v1/auth/login", {
        body: { handle: u.handle, password: u.password },
      });
      expect(res.headers.get("set-cookie")).toMatch(/Secure/i);
    });
  });

  describe(`API tokens on ${engine.name}`, () => {
    const a = useApp(engine);

    it("creates a token once, authenticates with it, and lists without secrets", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const { token, secret } = await a.token(cookie, { name: "ci" });
      expect(secret).toMatch(/^awiki_[\w-]{43}$/);
      expect(token).toMatchObject({
        name: "ci",
        scopes: ["read", "write", "comment", "share"],
        space: null,
        revoked_at: null,
      });

      const me = await a.call("GET", "/api/v1/me", { token: secret });
      expect(me.json).toMatchObject({
        kind: "user",
        via: "token",
        scopes: ["read", "write", "comment", "share"],
        token: { id: token.id },
      });

      const list = await a.call("GET", "/api/v1/tokens", { cookie });
      expect(list.status).toBe(200);
      expect(list.json.items.map((x: { id: string }) => x.id)).toContain(token.id);
      expect(list.text).not.toContain(secret);
      expect(list.text).not.toContain("secret_hash");
    });

    it("pages through tokens with a cursor", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        a.clock.advance(1);
        ids.push((await a.token(cookie, { name: `t${i}` })).token.id);
      }
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = cursor ? `?limit=2&cursor=${cursor}` : "?limit=2";
        const res = await a.call("GET", `/api/v1/tokens${q}`, { cookie });
        seen.push(...res.json.items.map((x: { id: string }) => x.id));
        cursor = res.json.next_cursor;
      } while (cursor);
      expect(seen).toEqual([...ids].reverse());
      expect((await a.call("GET", "/api/v1/tokens?limit=0", { cookie })).status).toBe(400);
      expect((await a.call("GET", "/api/v1/tokens?cursor=%%%", { cookie })).status).toBe(400);
    });

    it("needs the tokens scope, and never mints a wider token", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const plain = await a.token(cookie, { name: "plain", scopes: ["read"] });
      const denied = await a.call("GET", "/api/v1/tokens", { token: plain.secret });
      expect(denied.status).toBe(403);
      expect(denied.json.error.details).toEqual({ need: "tokens", reason: "scope" });

      const minter = await a.token(cookie, {
        name: "minter",
        scopes: ["read", "tokens"],
        expires_at: a.clock.t + 1000_000,
      });
      const wider = await a.call("POST", "/api/v1/tokens", {
        token: minter.secret,
        body: { name: "w", scopes: ["read", "write"] },
      });
      expect(wider.status).toBe(403);
      expect(wider.json.error.details).toEqual({ need: "write", reason: "scope" });
      const narrow = await a.call("POST", "/api/v1/tokens", {
        token: minter.secret,
        body: { name: "n", scopes: ["read"] },
      });
      expect(narrow.status).toBe(201);
      expect(narrow.json.token.expires_at).toBe(a.clock.t + 1000_000); // capped at the minter's expiry
      // Tokens need no Origin: no ambient credentials.
    });

    it("restricts tokens to a space and keeps restricted minters inside it", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const restricted = await a.token(cookie, {
        name: "r",
        scopes: ["read", "tokens"],
        space: u.handle,
      });
      expect(restricted.token).toMatchObject({ space: { id: u.space.id, name: u.handle } });
      const child = await a.call("POST", "/api/v1/tokens", {
        token: restricted.secret,
        body: { name: "c", scopes: ["read"] },
      });
      expect(child.json.token.space).toEqual({ id: u.space.id, name: u.handle });
      const other = await a.user();
      const outside = await a.call("POST", "/api/v1/tokens", {
        token: restricted.secret,
        body: { name: "e", scopes: ["read"], space: other.handle },
      });
      expect(outside.status).toBe(403);
      expect(outside.json.error.details).toEqual({ need: "tokens", reason: "space_restricted" });
      const missing = await a.call("POST", "/api/v1/tokens", {
        cookie,
        origin: ORIGIN,
        body: { name: "x", space: "no-such-space" },
      });
      expect(missing.status).toBe(400);
    });

    it("revokes, and reports bad, expired and revoked bearers as 401", async () => {
      const u = await a.user();
      const other = await a.user();
      const cookie = await a.signIn(u.handle);
      const t1 = await a.token(cookie, { name: "a" });
      const otherCookie = await a.signIn(other.handle);
      const notMine = await a.call("DELETE", `/api/v1/tokens/${t1.token.id}`, {
        cookie: otherCookie,
        origin: ORIGIN,
      });
      expect(notMine.status).toBe(404);
      expect(
        (await a.call("DELETE", `/api/v1/tokens/${t1.token.id}`, { cookie, origin: ORIGIN }))
          .status,
      ).toBe(204);
      expect(
        (await a.call("DELETE", `/api/v1/tokens/${t1.token.id}`, { cookie, origin: ORIGIN }))
          .status,
      ).toBe(204);
      expect(
        (await a.call("DELETE", "/api/v1/tokens/tk_000000000000", { cookie, origin: ORIGIN }))
          .status,
      ).toBe(404);
      expect(
        (await a.call("DELETE", "/api/v1/tokens/garbage", { cookie, origin: ORIGIN })).status,
      ).toBe(404);

      const revoked = await a.call("GET", "/api/v1/me", { token: t1.secret });
      expect(revoked.status).toBe(401);
      expect(revoked.json.error.details).toEqual({ reason: "revoked" });

      const t2 = await a.token(cookie, { name: "b", expires_at: a.clock.t + 1000 });
      a.clock.advance(1000);
      expect((await a.call("GET", "/api/v1/me", { token: t2.secret })).json.error.details).toEqual({
        reason: "expired",
      });

      for (const header of [
        "Bearer junk",
        "Basic abc",
        "Bearer",
        `Bearer awiki_${"x".repeat(43)}`,
      ]) {
        const res = await a.call("GET", "/api/v1/me", { headers: { Authorization: header } });
        expect(res.status).toBe(401);
        expect(res.json.error.details).toEqual({ reason: "invalid" });
      }
      const past = await a.call("POST", "/api/v1/tokens", {
        cookie,
        origin: ORIGIN,
        body: { name: "p", expires_at: 1 },
      });
      expect(past.status).toBe(400);
    });

    it("rejects tokens of disabled users", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const { secret } = await a.token(cookie, { name: "a" });
      await a
        .ctx()
        .q.updateTable("users")
        .set({ disabled_at: a.clock.t })
        .where("id", "=", u.user.id)
        .execute();
      expect((await a.call("GET", "/api/v1/me", { token: secret })).status).toBe(401);
      expect((await a.call("GET", "/api/v1/me", { cookie })).json.kind).toBe("anonymous");
    });
  });
}
