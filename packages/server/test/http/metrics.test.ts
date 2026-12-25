import { describe, expect, it } from "vitest";
import { enqueueJob } from "../../src/index.js";
import { isPrivateAddress } from "../../src/routes/metrics.js";
import { ENGINES, uniq } from "../store/harness.js";
import { CONFIG, useApp } from "./app.js";

describe("isPrivateAddress", () => {
  it.each([
    ["127.0.0.1", true],
    ["::1", true],
    ["::ffff:127.0.0.1", true],
    ["10.2.3.4", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["192.168.1.10", true],
    ["fd12::1", true],
    ["fe80::1", true],
    ["172.32.0.1", false],
    ["8.8.8.8", false],
    ["::ffff:8.8.8.8", false],
    ["2001:db8::1", false],
    ["local", false],
    ["", false],
  ])("%s → %s", (ip, expected) => {
    expect(isPrivateAddress(ip)).toBe(expected);
  });
});

for (const engine of ENGINES) {
  describe(`GET /metrics (${engine.name})`, () => {
    const t = useApp(engine);
    const fromIp = (ip: string, headers: Record<string, string> = {}) =>
      t.app().request("/metrics", { headers }, { incoming: { socket: { remoteAddress: ip } } });

    it("reports job queue depth by type and state", async () => {
      const type = uniq("metric");
      await enqueueJob(t.ctx(), { type, key: `${type}:1` });
      await enqueueJob(t.ctx(), { type, key: `${type}:2` });
      await enqueueJob(t.ctx(), { type, key: `${type}:2` });
      const res = await fromIp("10.0.0.5");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/plain; version=0\.0\.4/);
      const body = await res.text();
      expect(body).toContain("# TYPE awiki_jobs gauge");
      expect(body).toContain(`awiki_jobs{type="${type}",state="queued"} 2`);
    });

    it("refuses public clients without an admin token", async () => {
      const res = await fromIp("8.8.8.8");
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "unauthenticated" } });

      const member = await t.user();
      const { secret } = await t.token(await t.signIn(member.handle));
      const forbidden = await fromIp("8.8.8.8", { Authorization: `Bearer ${secret}` });
      expect(forbidden.status).toBe(403);
      expect(await forbidden.json()).toMatchObject({
        error: { code: "forbidden", details: { need: "admin" } },
      });
    });

    it("lets an admin token in from anywhere, but not one without the admin scope", async () => {
      const admin = await t.user({ role: "admin" });
      const cookie = await t.signIn(admin.handle);
      const scoped = await t.token(cookie, { name: "m", scopes: ["read", "admin"] });
      const ok = await fromIp("8.8.8.8", { Authorization: `Bearer ${scoped.secret}` });
      expect(ok.status).toBe(200);

      const readOnly = await t.token(cookie, { name: "r", scopes: ["read"] });
      const res = await fromIp("8.8.8.8", { Authorization: `Bearer ${readOnly.secret}` });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { details: { reason: "scope" } } });
    });
  });

  describe(`GET /metrics private-network rule (${engine.name})`, () => {
    describe("trust_proxy = 0", () => {
      const t = useApp(engine);
      const from = (ip: string, headers: Record<string, string> = {}) =>
        t.app().request("/metrics", { headers }, { incoming: { socket: { remoteAddress: ip } } });

      it("lets a private socket peer in when no proxy header is present", async () => {
        expect((await from("127.0.0.1")).status).toBe(200);
      });

      it.each([
        ["X-Forwarded-For", "203.0.113.9"],
        ["X-Forwarded-For", "10.0.0.1"],
        ["Forwarded", "for=203.0.113.9"],
        ["X-Real-IP", "203.0.113.9"],
      ])("refuses a private peer whose request carries %s: %s", async (name, value) => {
        // A proxy that trust_proxy does not declare: the peer is the proxy.
        const res = await from("10.0.0.2", { [name]: value });
        expect(res.status).toBe(401);
      });
    });

    describe("trust_proxy = 2", () => {
      const t = useApp(engine, { ...CONFIG, trustProxy: 2 });
      const from = (ip: string, xff?: string) =>
        t
          .app()
          .request(
            "/metrics",
            { headers: xff === undefined ? {} : { "X-Forwarded-For": xff } },
            { incoming: { socket: { remoteAddress: ip } } },
          );

      it("judges the second entry from the right", async () => {
        expect((await from("10.0.0.2", "203.0.113.9, 10.1.1.1, 10.0.0.3")).status).toBe(200);
        expect((await from("10.0.0.2", "10.1.1.1, 203.0.113.9, 10.0.0.3")).status).toBe(401);
      });

      it("refuses fewer hops than trusted proxies, without falling back", async () => {
        // The old fallback took hops[0] (client-written) or the private socket.
        expect((await from("10.0.0.2", "10.1.1.1")).status).toBe(401);
        expect((await from("10.0.0.2")).status).toBe(401);
      });

      it("refuses when the nearest peer is public (a client on the open port)", async () => {
        expect((await from("203.0.113.7", "10.1.1.1, 10.0.0.3")).status).toBe(401);
      });
    });
  });
}
