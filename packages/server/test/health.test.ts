import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";

describe("server", () => {
  it("answers health checks", async () => {
    const res = await createApp().request("/api/v1/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Request-Id")).toMatch(/^req_[0-9a-z]{12}$/);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("returns a typed error for unknown routes", async () => {
    const res = await createApp().request("/api/v1/nope");
    expect(res.status).toBe(404);
    const requestId = res.headers.get("X-Request-Id");
    expect(requestId).toMatch(/^req_/);
    expect(await res.json()).toMatchObject({ error: { code: "not_found", request_id: requestId } });
  });
});

describe("server errors", () => {
  it("maps thrown AwikiErrors to their status and body", async () => {
    const { AwikiError } = await import("@awiki/core");
    const app = createApp();
    app.get("/boom", () => {
      throw new AwikiError("conflict", "Changed.", { hint: "Pull first." });
    });
    const res = await app.request("/boom");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: "conflict",
        message: "Changed.",
        hint: "Pull first.",
        next: [],
        request_id: res.headers.get("X-Request-Id"),
        retryable: false,
      },
    });
  });

  it("hides unexpected errors", async () => {
    const app = createApp();
    app.get("/boom", () => {
      throw new Error("secret detail");
    });
    const res = await app.request("/boom");
    expect(res.status).toBe(500);
    expect(res.headers.get("X-Request-Id")).toMatch(/^req_/);
    const text = await res.text();
    expect(text).not.toContain("secret");
    expect(JSON.parse(text).error.code).toBe("internal");
  });
});
