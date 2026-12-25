import { describe, expect, it } from "vitest";
import { enqueueJob } from "../../src/index.js";
import { isPrivateAddress } from "../../src/routes/metrics.js";
import { ENGINES, uniq } from "../store/harness.js";
import { useApp } from "./app.js";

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
}
