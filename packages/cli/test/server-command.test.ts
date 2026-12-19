import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/run.js";
import { freePorts } from "./helpers/ports.js";

/**
 * Acceptance item 1 (§21.5): `awiki server --data <dir> --bootstrap-admin
 * alice` starts on a clean directory, `/api/v1/ready` is 200 and the admin
 * can sign in with the printed one-time password. Runs the built binary
 * (`pnpm build` first, as CI does), so the lazy server import and SIGINT
 * handling are the real ones.
 */
const BIN = join(dirname(fileURLToPath(import.meta.url)), "../dist/bin.js");

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
});

/** Starts `awiki server … --json` and resolves with its first stdout line, parsed. */
async function startCli(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [BIN, "server", ...args, "--json"], {
    env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });
  const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream })[
    Symbol.asyncIterator
  ]();
  const first = await Promise.race([
    lines.next(),
    new Promise<never>((_, fail) =>
      child.once("exit", (code) => fail(new Error(`exited ${code}: ${stderr}`))),
    ),
  ]);
  return { child, started: JSON.parse(String(first.value)), lines, stderr: () => stderr };
}

describe.skipIf(!existsSync(BIN))("awiki server (built binary)", () => {
  it("starts on a clean data dir, is ready, and the bootstrap admin can sign in", async () => {
    const data = join(await mkdtemp(join(tmpdir(), "awiki-server-")), "d");
    const addressFile = join(dirname(data), "address");
    const [port, contentPort] = await freePorts();
    const { child, started, lines } = await startCli(
      [
        "--data",
        data,
        "--bootstrap-admin",
        "alice",
        "--port",
        String(port),
        "--content-port",
        String(contentPort),
      ],
      { AWIKI_ADDRESS_FILE: addressFile },
    );
    expect(started).toMatchObject({
      state: "listening",
      app_url: `http://localhost:${port}`,
      content_url: `http://127.0.0.1:${contentPort}`,
      database: "sqlite",
      data_dir: data,
      bootstrap_admin: { handle: "alice", password: expect.any(String) },
    });

    expect((await readFile(addressFile, "utf8")).trim()).toBe(started.app_address);
    const ready = await fetch(`http://127.0.0.1:${port}/api/v1/ready`);
    expect(ready.status).toBe(200);

    const login = await fetch(`http://127.0.0.1:${port}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: started.app_url },
      body: JSON.stringify({ handle: "alice", password: started.bootstrap_admin.password }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toMatch(/awiki_session=/);

    // The pass key is kept in the data dir, owner-only.
    expect((await stat(join(data, "secrets", "pass.key"))).mode & 0o777).toBe(0o600);

    // SIGINT closes both origins and exits 0.
    const exited = new Promise<number | null>((ok) => child.once("exit", ok));
    child.kill("SIGINT");
    const stopped = await lines.next();
    expect(JSON.parse(String(stopped.value))).toEqual({ state: "stopped", signal: "SIGINT" });
    expect(await exited).toBe(0);
    expect(existsSync(addressFile)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/api/v1/ready`)).rejects.toThrow();

    // A second start reuses the data: no new admin, no password printed.
    const again = await startCli([
      "--data",
      data,
      "--bootstrap-admin",
      "alice",
      "--port",
      String(port),
      "--content-port",
      String(contentPort),
    ]);
    expect(again.started.bootstrap_admin).toBeNull();
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/ready`)).status).toBe(200);
    again.child.kill("SIGTERM");
    expect(JSON.parse(String((await again.lines.next()).value)).signal).toBe("SIGTERM");
  }, 30_000);

  it("takes settings from AWIKI_* and a config file, flags winning", async () => {
    const dir = await mkdtemp(join(tmpdir(), "awiki-server-cfg-"));
    const [port, contentPort] = await freePorts();
    const cfg = join(dir, "awiki.toml");
    await import("node:fs/promises").then((fs) =>
      fs.writeFile(cfg, `data_dir = "${join(dir, "from-file")}"\nport = 1\n`),
    );
    const { child, started } = await startCli(["--config", cfg, "--port", String(port)], {
      AWIKI_CONTENT_PORT: String(contentPort),
    });
    expect(started).toMatchObject({
      data_dir: join(dir, "from-file"),
      app_url: `http://localhost:${port}`,
      content_url: `http://127.0.0.1:${contentPort}`,
      bootstrap_admin: null,
    });
    expect(await readFile(join(dir, "from-file", "secrets", "pass.key"))).toHaveLength(32);
    child.kill("SIGINT");
  }, 30_000);
});

describe("awiki server argument errors", () => {
  it("reports bad settings as invalid_argument without starting", async () => {
    const io = {
      env: { AWIKI_PORT: "99999" },
      cwd: tmpdir(),
      home: tmpdir(),
      hostname: "t",
      platform: "linux" as const,
      fetch,
      sleep: async () => {},
      now: () => 0,
      readStdin: async () => "",
      log: () => {},
      openUrl: () => {},
      stdoutIsTTY: false,
      print: () => {},
      waitForShutdown: () => new Promise<string>(() => {}),
    };
    const bad = await run(["server", "--json"], io);
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.stderr).error).toMatchObject({ code: "invalid_argument" });
    expect(JSON.parse(bad.stderr).error.message).toMatch(/port/);
    const missing = await run(["server", "--config", "/nonexistent/awiki.toml", "--json"], {
      ...io,
      env: {},
    });
    expect(missing.code).toBe(2);
    expect((await run(["server", "extra"], { ...io, env: {} })).code).toBe(2);
    const dir = await mkdtemp(join(tmpdir(), "awiki-bad-toml-"));
    await writeFile(join(dir, "awiki.toml"), 'data_dir = "unterminated\n');
    const malformed = await run(["server", "--config", "awiki.toml", "--json"], {
      ...io,
      env: {},
      cwd: dir,
    });
    expect(malformed.code).toBe(2);
    expect(JSON.parse(malformed.stderr).error).toMatchObject({
      code: "invalid_argument",
      details: { field: "config" },
    });
  });
});
