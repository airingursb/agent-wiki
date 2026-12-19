import { describe, expect, it } from "vitest";
import { API_PREFIX, DEFAULT_PORT } from "../src/index.js";

describe("core constants", () => {
  it("uses the documented API prefix and port", () => {
    expect(API_PREFIX).toBe("/api/v1");
    expect(DEFAULT_PORT).toBe(7420);
  });
});
