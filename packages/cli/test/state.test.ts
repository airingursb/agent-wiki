import { mkdtemp, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bindingKey, getBinding, saveBinding } from "../src/bindings.js";
import { normalizeServer, resolveServer } from "../src/config.js";
import { credentialsPath, saveCredential, tokenFor } from "../src/credentials.js";
import { resolvePaths } from "../src/paths.js";

describe("paths", () => {
  it("follows XDG on unix and APPDATA on Windows", () => {
    expect(resolvePaths({}, "/home/a", "linux")).toEqual({
      configDir: "/home/a/.config/awiki",
      stateDir: "/home/a/.local/state/awiki",
    });
    expect(
      resolvePaths({ XDG_CONFIG_HOME: "/c", XDG_STATE_HOME: "/s" }, "/home/a", "darwin"),
    ).toEqual({ configDir: "/c/awiki", stateDir: "/s/awiki" });
    expect(resolvePaths({ APPDATA: "C:/R", LOCALAPPDATA: "C:/L" }, "C:/U", "win32").configDir).toBe(
      join("C:/R", "awiki"),
    );
  });
});

describe("servers", () => {
  it.each([
    ["http://localhost:7420/", "http://localhost:7420"],
    ["https://wiki.example.com/p/pg_x", "https://wiki.example.com"],
    ["wiki.example.com", "https://wiki.example.com"],
  ])("normalizeServer(%s)", (raw, expected) => {
    expect(normalizeServer(raw)).toBe(expected);
  });

  it("rejects credentials and odd schemes", () => {
    expect(() => normalizeServer("https://u:p@wiki.example.com")).toThrow("credentials");
    expect(() => normalizeServer("ftp://wiki.example.com")).toThrow("http(s)");
  });

  it("prefers the selector origin, then --server, then AWIKI_URL, then config", () => {
    const config = { default_server: "https://d.example", servers: {} };
    expect(
      resolveServer(
        {
          selectorOrigin: "https://s.example",
          flag: "https://f.example",
          env: { AWIKI_URL: "https://e.example" },
        },
        config,
      ),
    ).toBe("https://s.example");
    expect(
      resolveServer({ flag: "https://f.example", env: { AWIKI_URL: "https://e.example" } }, config),
    ).toBe("https://f.example");
    expect(resolveServer({ env: { AWIKI_URL: "https://e.example" } }, config)).toBe(
      "https://e.example",
    );
    expect(resolveServer({ env: {} }, config)).toBe("https://d.example");
    expect(() => resolveServer({ env: {} }, { servers: {} })).toThrow("No server configured");
  });
});

describe("credentials", () => {
  it("are stored with mode 0600, and AWIKI_TOKEN wins", async () => {
    const home = await mkdtemp(join(tmpdir(), "awiki-cred-"));
    const paths = resolvePaths({}, home, "linux");
    await saveCredential(paths, "https://w.example", {
      token: "awiki_stored",
      token_id: null,
      handle: "a",
      saved_at: 0,
    });
    expect((await stat(credentialsPath(paths))).mode & 0o777).toBe(0o600);
    expect(await tokenFor(paths, "https://w.example", {})).toBe("awiki_stored");
    expect(await tokenFor(paths, "https://w.example", { AWIKI_TOKEN: "awiki_env" })).toBe(
      "awiki_env",
    );
    expect(await tokenFor(paths, "https://other.example", {})).toBeNull();
  });
});

describe("bindings", () => {
  it("are keyed by real path, so a symlink and the file share one binding", async () => {
    const dir = await mkdtemp(join(tmpdir(), "awiki-bind-"));
    const paths = resolvePaths({}, dir, "linux");
    await writeFile(join(dir, "report.html"), "x");
    await symlink(join(dir, "report.html"), join(dir, "link.html"));
    const key = await bindingKey("report.html", dir);
    expect(await bindingKey("link.html", dir)).toBe(key);
    const binding = {
      server: "https://w.example",
      page: "pg_0000000000aa",
      version: { id: "v_0000000000aa", number: 1 },
      sha256: "0".repeat(64),
      updated_at: 1,
    };
    await saveBinding(paths, key, binding);
    expect(await getBinding(paths, await bindingKey("./link.html", dir))).toEqual(binding);
  });
});
