import { describe, expect, it } from "vitest";
import { ENGINES } from "../store/harness.js";
import { ORIGIN, useApp } from "./app.js";

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

for (const engine of ENGINES) {
  describe(`sign-in pages on ${engine.name}`, () => {
    const a = useApp(engine);

    it("shows the sign-in card with the agent hint and no script", async () => {
      const res = await a.call("GET", "/login");
      expect(res.status).toBe(200);
      expect(res.text).toContain("<h1>Sign in</h1>");
      expect(res.text).toContain('class="card"');
      expect(res.text).toContain("No account? Ask an admin for an invite link.");
      expect(res.text).toContain(`<code>awiki login ${ORIGIN}</code>`);
      expect(res.text).not.toMatch(/<script/i);
      expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    });

    it("says why the visitor is here without naming a private page", async () => {
      const o = await a.user();
      const cookie = await a.signIn(o.handle);
      const { secret } = await a.token(cookie, { name: "t", scopes: ["read", "write"] });
      const pub = await a.call("POST", "/api/v1/pages", {
        token: secret,
        body: { content: "<p>x</p>", title: "Secret merger plan" },
      });
      expect(pub.status).toBe(201);
      const id = pub.json.page.id as string;

      const visit = await a.call("GET", `/p/${id}`);
      expect(visit.status).toBe(303);
      const loginPage = await a.call("GET", visit.headers.get("Location") as string);
      expect(loginPage.text).toContain("Sign in to open this page.");
      expect(loginPage.text).not.toContain("Secret merger plan");

      const cli = await a.call("GET", `/login?next=${encodeURIComponent("/login/cli?code=X")}`);
      expect(cli.text).toContain("Sign in to approve a login from your terminal.");
    });

    it("keeps the handle and marks the password after a wrong attempt", async () => {
      const o = await a.user();
      const res = await a.call("POST", "/login", {
        headers: FORM,
        origin: ORIGIN,
        body: form({ handle: o.handle, password: "nope", next: "/" }),
      });
      expect(res.status).toBe(401);
      expect(res.text).toContain(`value="${o.handle}"`);
      expect(res.text).toContain('aria-invalid="true" aria-describedby="password-err"');
      expect(res.text).toContain('id="password-err" role="alert">Wrong handle or password.');
    });

    it("escapes a handle typed into the form", async () => {
      const res = await a.call("POST", "/login", {
        headers: FORM,
        origin: ORIGIN,
        body: form({ handle: '"><img src=x>', password: "nope", next: "/" }),
      });
      expect(res.status).toBe(401);
      expect(res.text).not.toContain("<img src=x>");
      expect(res.text).toContain("&#34;&#62;&#60;img src=x&#62;");
    });

    it("tells a signed-in visitor who they are", async () => {
      const o = await a.user();
      const cookie = await a.signIn(o.handle);
      const res = await a.call("GET", "/login?next=%2Faccount", { cookie });
      expect(res.text).toContain(`You're signed in as <strong>@${o.handle}</strong>`);
      expect(res.text).toContain('<a href="/account">Continue</a>');
    });
  });
}
