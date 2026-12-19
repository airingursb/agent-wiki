import { describe, expect, it } from "vitest";
import { AwikiError, toErrorBody } from "../src/errors.js";

describe("errors", () => {
  it("serialises code, message, hint and details", () => {
    const e = new AwikiError("conflict", "Page changed.", {
      hint: "Run awiki pull.",
      details: { liveVersion: "v_0123456789ab" },
    });
    expect(e.status).toBe(409);
    expect(JSON.parse(JSON.stringify(e))).toEqual({
      error: {
        code: "conflict",
        message: "Page changed.",
        hint: "Run awiki pull.",
        details: { liveVersion: "v_0123456789ab" },
      },
    });
  });

  it("uses a null hint and omits details when not given", () => {
    expect(new AwikiError("not_found", "Nope.").toJSON()).toEqual({
      error: { code: "not_found", message: "Nope.", hint: null },
    });
  });

  it("hides unknown errors behind a generic internal error", () => {
    expect(toErrorBody(new Error("db password is hunter2"))).toEqual({
      error: { code: "internal", message: "Internal error.", hint: null },
    });
  });
});
