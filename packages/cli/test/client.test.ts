import { describe, expect, it } from "vitest";
import { ApiClient, ApiError, type Fetch } from "../src/client.js";

function client(fetch: Fetch, sleeps: number[] = []) {
  return new ApiClient({
    server: "http://wiki.test",
    token: "awiki_x",
    fetch,
    userAgent: "awiki/test",
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
  });
}

const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });
const fail = (status: number, retryable = false) =>
  new Response(
    JSON.stringify({
      error: {
        code: status === 409 ? "conflict" : "unavailable",
        message: "no",
        hint: "h",
        next: ["awiki pull x"],
        request_id: "req_1",
        retryable,
      },
    }),
    { status, headers: { "x-request-id": "req_1" } },
  );

describe("ApiClient", () => {
  it("sends the token, user agent and JSON body under /api/v1", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    await client(async (url, init) => {
      seen = { url, init };
      return ok();
    }).request("POST", "/pages", { body: { a: 1 }, query: { limit: 5, cursor: undefined } });
    expect(seen?.url).toBe("http://wiki.test/api/v1/pages?limit=5");
    const headers = new Headers(seen?.init.headers);
    expect(headers.get("authorization")).toBe("Bearer awiki_x");
    expect(headers.get("user-agent")).toBe("awiki/test");
    expect(seen?.init.body).toBe('{"a":1}');
  });

  it("retries 503, 429 and network errors with the same idempotency key", async () => {
    const keys: (string | null)[] = [];
    const sleeps: number[] = [];
    const answers: Array<() => Response> = [
      () => fail(503, true),
      () => {
        throw new TypeError("fetch failed");
      },
      () => fail(429, true),
      ok,
    ];
    const res = await client(async (_url, init) => {
      keys.push(new Headers(init.headers).get("idempotency-key"));
      return (answers.shift() as () => Response)();
    }, sleeps).request("POST", "/pages", { body: {}, idempotent: true });
    expect(res.status).toBe(200);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[\x21-\x7e]{1,128}$/);
    expect(sleeps).toEqual([500, 2000, 5000]);
  });

  it("gives up after the last retry with the server's error", async () => {
    const err = await client(async () => fail(503))
      .request("GET", "/me")
      .catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("unavailable");
    expect(err.requestId).toBe("req_1");
  });

  it("honours Retry-After when longer than the backoff", async () => {
    const sleeps: number[] = [];
    let first = true;
    await client(async () => {
      if (!first) return ok();
      first = false;
      return new Response("{}", { status: 429, headers: { "retry-after": "3" } });
    }, sleeps).request("GET", "/me");
    expect(sleeps).toEqual([3000]);
  });

  it("does not retry a conflict and keeps its next commands and request id", async () => {
    let calls = 0;
    const err = await client(async () => {
      calls++;
      return fail(409);
    })
      .request("POST", "/pages/x/versions", { body: {} })
      .catch((e) => e);
    expect(calls).toBe(1);
    expect(err.code).toBe("conflict");
    expect(err.exitCode).toBe(6);
    expect(err.toJSON().error).toMatchObject({
      next: ["awiki pull x"],
      request_id: "req_1",
      hint: "h",
    });
  });

  it("turns a dead server into `unavailable` after retrying", async () => {
    const err = await client(async () => {
      throw new TypeError("connect ECONNREFUSED");
    })
      .request("GET", "/me")
      .catch((e) => e);
    expect(err.code).toBe("unavailable");
    expect(err.message).toContain("ECONNREFUSED");
  });

  it("maps an error without a body to a code from the status", async () => {
    const err = await client(async () => new Response("nope", { status: 404 }))
      .request("GET", "/x")
      .catch((e) => e);
    expect(err.code).toBe("not_found");
  });
});
