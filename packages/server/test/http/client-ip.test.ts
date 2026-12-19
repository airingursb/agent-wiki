import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { clientIp } from "../../src/http/client-ip.js";

/** Runs clientIp inside a request with a fake socket peer, as @hono/node-server provides. */
async function ipFor(trustProxy: number, xff?: string, peer = "203.0.113.9"): Promise<string> {
  const app = new Hono();
  app.get("/", (c) => c.text(clientIp(c, trustProxy)));
  const res = await app.request(
    "/",
    { headers: xff ? { "X-Forwarded-For": xff } : {} },
    { incoming: { socket: { remoteAddress: peer } } },
  );
  return res.text();
}

describe("clientIp", () => {
  it("uses the socket peer and ignores X-Forwarded-For by default", async () => {
    expect(await ipFor(0)).toBe("203.0.113.9");
    expect(await ipFor(0, "10.0.0.1")).toBe("203.0.113.9");
  });

  it("takes the Nth entry from the right behind N proxies", async () => {
    // client spoofs "1.1.1.1"; the one proxy appends the real client address.
    expect(await ipFor(1, "1.1.1.1, 198.51.100.7")).toBe("198.51.100.7");
    // CDN + load balancer: two appended entries, the client is second from the right.
    expect(await ipFor(2, "1.1.1.1, 198.51.100.7, 10.0.0.5")).toBe("198.51.100.7");
  });

  it("falls back sensibly when headers are short or missing", async () => {
    expect(await ipFor(2, "198.51.100.7")).toBe("198.51.100.7");
    expect(await ipFor(1)).toBe("203.0.113.9");
    const app = new Hono();
    app.get("/", (c) => c.text(clientIp(c)));
    expect(await (await app.request("/")).text()).toBe("local");
  });
});
