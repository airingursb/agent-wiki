import { describe, expect, it } from "vitest";
import {
  AwikiError,
  ERROR_EXIT,
  ERROR_RETRYABLE,
  ERROR_STATUS,
  type ErrorCode,
  toErrorBody,
} from "../src/errors.js";

describe("errors", () => {
  it("serialises every field, with details when given", () => {
    const e = new AwikiError("conflict", "Page changed.", {
      hint: "Run awiki pull.",
      next: ["awiki pull pg_0123456789ab"],
      details: { reason: "stale_base" },
    });
    expect(e.status).toBe(409);
    expect(e.exitCode).toBe(6);
    expect(e.toBody("req_0123456789ab")).toEqual({
      error: {
        code: "conflict",
        message: "Page changed.",
        hint: "Run awiki pull.",
        next: ["awiki pull pg_0123456789ab"],
        details: { reason: "stale_base" },
        request_id: "req_0123456789ab",
        retryable: false,
      },
    });
  });

  it("uses null hint and request id, empty next, and omits details by default", () => {
    expect(JSON.parse(JSON.stringify(new AwikiError("not_found", "Nope.")))).toEqual({
      error: {
        code: "not_found",
        message: "Nope.",
        hint: null,
        next: [],
        request_id: null,
        retryable: false,
      },
    });
  });

  it("defaults retryable from the code and lets callers override it", () => {
    expect(new AwikiError("rate_limited", "Slow down.").retryable).toBe(true);
    expect(new AwikiError("unavailable", "DB down.").retryable).toBe(true);
    expect(new AwikiError("unavailable", "DB down.", { retryable: false }).retryable).toBe(false);
  });

  it("hides unknown errors behind a generic internal error", () => {
    expect(toErrorBody(new Error("db password is hunter2"), "req_0123456789ab")).toEqual({
      error: {
        code: "internal",
        message: "Internal error.",
        hint: null,
        next: [],
        request_id: "req_0123456789ab",
        retryable: false,
      },
    });
  });

  it("has a status, a retry flag and an exit code for every code", () => {
    const codes = Object.keys(ERROR_STATUS) as ErrorCode[];
    expect(Object.keys(ERROR_RETRYABLE).sort()).toEqual([...codes].sort());
    expect(Object.keys(ERROR_EXIT).sort()).toEqual([...codes].sort());
    for (const code of codes) {
      expect(ERROR_RETRYABLE[code]).toBe(code === "rate_limited" || code === "unavailable");
    }
  });
});
