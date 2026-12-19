import { describe, expect, it } from "vitest";
import { LoginAlreadyClaimed, pollCliLogin, transaction } from "../../src/index.js";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

function form(fields: Record<string, string | string[]>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) p.append(k, x);
  return p.toString();
}
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

for (const engine of ENGINES) {
  describe(`awiki login browser flow on ${engine.name}`, () => {
    const a = useApp(engine);

    async function start(body?: unknown) {
      const res = await a.call(
        "POST",
        "/api/v1/auth/cli/start",
        body === undefined ? {} : { body },
      );
      expect(res.status).toBe(201);
      return res.json as {
        code: string;
        verify_url: string;
        poll_token: string;
        interval_ms: number;
        expires_at: number;
      };
    }
    const poll = (poll_token: string) =>
      a.call("POST", "/api/v1/auth/cli/poll", { body: { poll_token } });
    const approve = (
      cookie: string,
      fields: Record<string, string | string[]>,
      origin: string | null = ORIGIN,
    ) => a.call("POST", "/login/cli", { cookie, origin, headers: FORM, body: form(fields) });

    it("starts, waits for approval, and hands the token over exactly once", async () => {
      const u = await a.user();
      const s = await start({ client: "awiki/0.1.0 node/22", scopes: ["read", "write"] });
      expect(s.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      expect(s.verify_url).toBe(`${ORIGIN}/login/cli?code=${s.code}`);
      expect(s.interval_ms).toBe(2000);
      expect(s.expires_at).toBe(a.clock.t + 10 * 60 * 1000);

      expect((await poll(s.poll_token)).json).toEqual({ state: "pending" });
      const fast = await poll(s.poll_token);
      expect(fast.status).toBe(429);
      expect(fast.headers.get("Retry-After")).toBe("2");

      const cookie = await a.signIn(u.handle);
      const pageRes = await a.call("GET", `/login/cli?code=${s.code}`, { cookie });
      expect(pageRes.status).toBe(200);
      expect(pageRes.text).toContain(s.code);
      expect(pageRes.text).toContain('value="read" checked');
      expect(pageRes.text).not.toContain('value="share"'); // not requested
      expect(pageRes.headers.get("Content-Security-Policy")).toMatch(/default-src 'none'/);
      expect(pageRes.headers.get("X-Frame-Options")).toBe("DENY");

      const ok = await approve(cookie, {
        code: s.code,
        decision: "approve",
        scopes: ["read"],
        expires: "30d",
        space: "",
      });
      expect(ok.status).toBe(200);
      expect(ok.text).toContain("Approved");

      a.clock.advance(2000);
      const got = await poll(s.poll_token);
      expect(got.json).toMatchObject({
        state: "approved",
        token_info: {
          scopes: ["read"],
          name: "cli: awiki/0.1.0 node/22",
          expires_at: a.clock.t - 2000 + 30 * 86400_000,
        },
        user: { id: u.user.id, handle: u.handle },
      });
      const me = await a.call("GET", "/api/v1/me", { token: got.json.token });
      expect(me.json).toMatchObject({ via: "token", scopes: ["read"], user: { handle: u.handle } });

      a.clock.advance(2000);
      expect((await poll(s.poll_token)).json).toEqual({ state: "expired" });
      // The code can't be answered again either.
      expect(
        (
          await approve(cookie, {
            code: s.code,
            decision: "approve",
            scopes: ["read"],
            expires: "30d",
          })
        ).status,
      ).toBe(404);
    });

    it("sends signed-out visitors to the sign-in form and back", async () => {
      const s = await start();
      const res = await a.call("GET", `/login/cli?code=${s.code}`);
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe(
        `/login?next=${encodeURIComponent(`/login/cli?code=${s.code}`)}`,
      );
      const formPage = await a.call(
        "GET",
        `/login?next=${encodeURIComponent(`/login/cli?code=${s.code}`)}`,
      );
      expect(formPage.text).toContain(`value="/login/cli?code=${s.code}"`);
    });

    it("signs in through the form, same-origin only, without open redirects", async () => {
      const u = await a.user();
      const body = form({
        handle: u.handle,
        password: u.password,
        next: "/login/cli?code=ABCD-EFGH",
      });
      const cross = await a.call("POST", "/login", {
        headers: FORM,
        body,
        origin: "https://evil.example",
      });
      expect(cross.status).toBe(401);
      expect(cross.headers.get("set-cookie")).toBeNull();
      const ok = await a.call("POST", "/login", { headers: FORM, body, origin: ORIGIN });
      expect(ok.status).toBe(303);
      expect(ok.headers.get("Location")).toBe("/login/cli?code=ABCD-EFGH");
      expect(ok.headers.get("set-cookie")).toMatch(/awiki_session=/);
      for (const next of [
        "//evil.example/x",
        "https://evil.example",
        "javascript:alert(1)",
        "/\\evil",
      ]) {
        const r = await a.call("POST", "/login", {
          headers: FORM,
          body: form({ handle: u.handle, password: u.password, next }),
          origin: ORIGIN,
        });
        expect(r.headers.get("Location")).toBe("/");
      }
      const wrong = await a.call("POST", "/login", {
        headers: FORM,
        body: form({ handle: u.handle, password: "x" }),
        origin: ORIGIN,
      });
      expect(wrong.status).toBe(401);
    });

    it("lets only a browser session approve, never an API token", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);
      const readOnly = await a.token(cookie, { name: "ro", scopes: ["read"] });
      const s = await start({ scopes: ["read", "write", "tokens"] });
      const viaToken = await a.call("GET", `/login/cli?code=${s.code}`, { token: readOnly.secret });
      expect(viaToken.status).toBe(303);
      const post = await a.call("POST", "/login/cli", {
        token: readOnly.secret,
        origin: ORIGIN,
        headers: FORM,
        body: form({
          code: s.code,
          decision: "approve",
          scopes: ["read", "write", "tokens"],
          expires: "never",
        }),
      });
      expect(post.status).toBe(303);
      expect(post.headers.get("Location")).toMatch(/^\/login\?next=/);
      a.clock.advance(2000);
      expect((await poll(s.poll_token)).json).toEqual({ state: "pending" });
    });

    it("shares the failed sign-in limit between the form and the API", async () => {
      const u = await a.user();
      for (let i = 0; i < 10; i++) {
        await a.call("POST", "/login", {
          headers: FORM,
          origin: ORIGIN,
          body: form({ handle: u.handle, password: "x" }),
        });
      }
      const formRes = await a.call("POST", "/login", {
        headers: FORM,
        origin: ORIGIN,
        body: form({ handle: u.handle, password: u.password }),
      });
      expect(formRes.status).toBe(429);
      expect(formRes.headers.get("set-cookie")).toBeNull();
      const api = await a.call("POST", "/api/v1/auth/login", {
        body: { handle: u.handle, password: u.password },
      });
      expect(api.status).toBe(429);
    });

    it("escapes the unverified client string", async () => {
      const u = await a.user();
      const s = await start({ client: `<script>alert("x")</script>` });
      const cookie = await a.signIn(u.handle);
      const res = await a.call("GET", `/login/cli?code=${s.code}`, { cookie });
      expect(res.text).not.toContain("<script>");
      expect(res.text).toContain("&#60;script&#62;");
      expect(res.text).toMatch(/not verified/);
    });

    it("ignores a cross-site approval (CSRF)", async () => {
      const u = await a.user();
      const s = await start();
      const cookie = await a.signIn(u.handle);
      for (const origin of [null, "https://evil.example"]) {
        const res = await approve(
          cookie,
          { code: s.code, decision: "approve", scopes: ["read"], expires: "never" },
          origin,
        );
        expect(res.status).toBe(303);
        expect(res.headers.get("Location")).toMatch(/^\/login\?next=/);
      }
      a.clock.advance(2000);
      expect((await poll(s.poll_token)).json).toEqual({ state: "pending" });
    });

    it("denies, refuses unrequested scopes, restricts to a space, and expires", async () => {
      const u = await a.user();
      const cookie = await a.signIn(u.handle);

      const d = await start();
      expect((await approve(cookie, { code: d.code, decision: "deny" })).text).toContain("Denied");
      expect((await poll(d.poll_token)).json).toEqual({ state: "denied" });

      const w = await start({ scopes: ["read"] });
      const wider = await approve(cookie, {
        code: w.code,
        decision: "approve",
        scopes: ["read", "admin"],
        expires: "30d",
      });
      expect(wider.status).toBe(400);
      const none = await approve(cookie, { code: w.code, decision: "approve", expires: "30d" });
      expect(none.status).toBe(400);
      const badSpace = await approve(cookie, {
        code: w.code,
        decision: "approve",
        scopes: ["read"],
        space: "nope",
        expires: "30d",
      });
      expect(badSpace.status).toBe(400);
      await approve(cookie, {
        code: w.code,
        decision: "approve",
        scopes: ["read"],
        space: u.handle,
        expires: "never",
      });
      a.clock.advance(2000);
      const got = await poll(w.poll_token);
      expect(got.json.token_info).toMatchObject({
        space: { id: u.space.id, name: u.handle },
        expires_at: null,
      });

      const e = await start();
      a.clock.advance(10 * 60 * 1000);
      expect((await poll(e.poll_token)).json).toEqual({ state: "expired" });
      expect((await a.call("GET", `/login/cli?code=${e.code}`, { cookie })).status).toBe(404);
    });

    it("rejects unknown poll tokens and bad start bodies", async () => {
      const res = await poll("nope");
      expect(res.status).toBe(401);
      expect(res.json.error.details).toEqual({ reason: "invalid" });
      expect(
        (await a.call("POST", "/api/v1/auth/cli/start", { body: { scopes: ["root"] } })).status,
      ).toBe(400);
      expect((await a.call("POST", "/api/v1/auth/cli/start", { body: { client: 5 } })).status).toBe(
        400,
      );
    });

    it.runIf(engine.name === "pg")(
      "returns the token to only one of three racing polls",
      async () => {
        const u = await a.user();
        const cookie = await a.signIn(u.handle);
        const s = await start();
        await approve(cookie, {
          code: s.code,
          decision: "approve",
          scopes: ["read"],
          expires: "30d",
        });
        a.clock.advance(2000);
        // Hold all three transactions open until each has begun, so the polls
        // really overlap (HTTP requests alone finish one after another here).
        const N = 3;
        let arrived = 0;
        let release: () => void = () => {};
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const once = () =>
          transaction(
            a.db(),
            async (ctx) => {
              arrived += 1;
              if (arrived === N) release();
              await gate;
              return pollCliLogin(ctx, s.poll_token);
            },
            a.clock,
          ).then(
            (r) => r.state,
            (err) => (err instanceof LoginAlreadyClaimed ? "expired" : Promise.reject(err)),
          );
        const states = (await Promise.all(Array.from({ length: N }, once))).sort();
        expect(states).toEqual(["approved", "expired", "expired"]);
        const tokens = await a
          .ctx()
          .q.selectFrom("tokens")
          .select("id")
          .where("user_id", "=", u.user.id)
          .execute();
        expect(tokens.length).toBe(1);
      },
    );
  });
}
