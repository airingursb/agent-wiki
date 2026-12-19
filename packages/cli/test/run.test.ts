import { describe, expect, it } from "vitest";
import { run } from "../src/run.js";
import { FakeApi, testIo } from "./fake-api.js";

describe("awiki", () => {
  it("prints help with no arguments", async () => {
    const r = await run([], await testIo(new FakeApi()));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: awiki");
  });

  it("prints the version as JSON", async () => {
    const r = await run(["--version", "--json"], await testIo(new FakeApi()));
    expect(JSON.parse(r.stdout)).toHaveProperty("version");
  });

  it("reports unknown commands as a typed JSON error on stderr", async () => {
    const r = await run(["frobnicate", "--json"], await testIo(new FakeApi()));
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(JSON.parse(r.stderr).error.code).toBe("invalid_argument");
  });

  it("has --help for every command", async () => {
    const io = await testIo(new FakeApi());
    for (const cmd of ["login", "logout", "whoami", "token", "publish"]) {
      const r = await run([cmd, "--help"], io);
      expect(r.code, cmd).toBe(0);
      expect(r.stdout, cmd).toContain(`awiki ${cmd}`);
      expect(r.stdout, cmd).toContain("Examples:");
    }
  });

  it("rejects unknown options instead of ignoring them", async () => {
    const r = await run(["whoami", "--jsn"], await testIo(new FakeApi()));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Unknown option --jsn");
  });
});
