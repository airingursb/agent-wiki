import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";

describe("server", () => {
  it("answers health checks", async () => {
    const res = await createApp().request("/api/v1/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("returns a typed error for unknown routes", async () => {
    const res = await createApp().request("/api/v1/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });
});
