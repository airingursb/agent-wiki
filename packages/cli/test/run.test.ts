import { describe, expect, it } from "vitest";
import { run } from "../src/run.js";

describe("awiki", () => {
  it("prints help with no arguments", () => {
    const r = run([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: awiki");
  });

  it("prints the version as JSON", () => {
    const r = run(["--version", "--json"]);
    expect(JSON.parse(r.stdout)).toHaveProperty("version");
  });

  it("reports unknown commands as a typed JSON error on stderr", () => {
    const r = run(["frobnicate", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    const { error } = JSON.parse(r.stderr);
    expect(error.code).toBe("invalid_argument");
    expect(error.request_id).toBeNull();
    expect(error.next).toEqual(["awiki --help"]);
  });
});
