import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createUser, hashPassword, transaction } from "@awiki/server";
import { loadStartConfig, type RunningServer, startServer } from "@awiki/server/start";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePorts } from "./helpers/ports.js";

/**
 * The built `awiki` binary against a listening server (AGENTS.md: CLI tests
 * run the built binary and assert on `--json`). The in-process tests cover
 * each command's cases; this checks the real entry point: argv, stdout,
 * stderr JSON and exit codes, for the read and page management commands.
 */
const BIN = join(dirname(fileURLToPath(import.meta.url)), "../dist/bin.js");
const PASSWORD = "correct horse battery";

let server: RunningServer;
let url: string;

beforeAll(async () => {
  if (!existsSync(BIN)) return;
  const data = await mkdtemp(join(tmpdir(), "awiki-bin-"));
  const [port, contentPort] = await freePorts();
  url = `http://127.0.0.1:${port}`;
  const { config } = loadStartConfig({
    flags: {
      data,
      port: String(port),
      contentPort: String(contentPort),
      publicUrl: url,
      contentUrl: `http://localhost:${contentPort}`,
    },
    env: {},
    cwd: data,
  });
  server = await startServer(config, {});
  const passwordHash = await hashPassword(PASSWORD);
  await transaction(server.db, async (ctx) => {
    await createUser(ctx, { handle: "alice", displayName: "Alice", passwordHash });
    await createUser(ctx, { handle: "bob", displayName: "Bob", passwordHash });
  });
}, 30_000);

afterAll(async () => {
  await server?.close();
});

async function tokenFor(handle: string): Promise<string> {
  const login = await fetch(`${url}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ handle, password: PASSWORD }),
  });
  expect(login.status).toBe(200);
  const cookie = /awiki_session=[^;]*/.exec(login.headers.get("set-cookie") ?? "")?.[0] ?? "";
  const res = await fetch(`${url}/api/v1/tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url, cookie },
    body: JSON.stringify({ name: "bin" }),
  });
  return ((await res.json()) as { secret: string }).secret;
}

/** A CLI home for `handle`, and a runner for the built binary inside it. */
async function home(handle: string) {
  const dir = await mkdtemp(join(tmpdir(), "awiki-bin-home-"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
  };
  const awiki = (...argv: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((ok) => {
      const child = spawn(process.execPath, [BIN, ...argv], { cwd: dir, env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("close", (code) => ok({ code, stdout, stderr }));
    });
  const j = async (...argv: string[]) => {
    const r = await awiki(...argv, "--json");
    if (r.code !== 0) throw new Error(`awiki ${argv.join(" ")}: exit ${r.code} ${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  expect((await awiki("login", url, "--token", await tokenFor(handle), "--json")).code).toBe(0);
  return { dir, awiki, j };
}

describe.skipIf(!existsSync(BIN))("built awiki binary", () => {
  it("publishes, reads, shares and manages a page end to end", async () => {
    const a = await home("alice");
    const b = await home("bob");
    await writeFile(join(a.dir, "plan.md"), "# Plan\n\n## Steps\n\none\n");
    const pub = await a.j("publish", "plan.md");
    const id = pub.page.id as string;

    expect((await a.j("get", "./plan.md")).page.title).toMatchObject({
      untrusted: true,
      text: "Plan",
    });
    expect((await a.j("read", id, "--section", "Steps")).markdown.text).toContain("one");
    expect((await a.awiki("content", id, "--raw")).stdout).toBe("# Plan\n\n## Steps\n\none\n");

    // Bob can't see it: typed error on stderr, nothing on stdout, exit 5.
    const hidden = await b.awiki("get", id, "--json");
    expect(hidden).toMatchObject({ code: 5, stdout: "" });
    expect(JSON.parse(hidden.stderr).error.code).toBe("not_found");

    await a.j("grant", id, "@bob", "--scope", "edit");
    expect((await b.j("pull", id)).result).toBe("created");
    await writeFile(join(b.dir, `${pub.page.slug}.md`), "# Plan\n\n## Steps\n\none\ntwo\n");
    expect((await b.j("publish", `${pub.page.slug}.md`)).version.number).toBe(2);
    expect((await a.j("pull", "./plan.md")).result).toBe("updated");
    expect(await readFile(join(a.dir, "plan.md"), "utf8")).toContain("two");

    // Bob may edit but not manage.
    const denied = await b.awiki("delete", id, "--yes", "--json");
    expect(denied.code).toBe(4);
    expect(JSON.parse(denied.stderr).error.details.need).toBe("manage");

    expect((await a.j("share", id, "--visibility", "internal")).page.visibility).toBe("internal");
    expect((await a.j("mv", id, "--slug", "the-plan")).page.slug).toBe("the-plan");
    expect((await a.j("resolve", `awiki://alice/${pub.page.slug}`)).via_alias).toBe(true);

    const noYes = await a.awiki("delete", id);
    expect(noYes.code).toBe(2);
    expect((await a.j("delete", id, "--yes")).next).toEqual([`awiki restore ${id}`]);
    const gone = await a.awiki("read", id, "--json");
    expect(gone.code).toBe(5);
    expect(JSON.parse(gone.stderr).error.code).toBe("gone");
    expect((await a.j("restore", id)).page.deleted_at).toBeNull();
  }, 60_000);
});
