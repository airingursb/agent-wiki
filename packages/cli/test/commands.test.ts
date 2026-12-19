import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { baseCopyPath } from "../src/bindings.js";
import { credentialsPath } from "../src/credentials.js";
import { resolvePaths } from "../src/paths.js";
import { run } from "../src/run.js";
import { FakeApi, SERVER, TOKEN, testIo } from "./fake-api.js";

async function signedIn() {
  const api = new FakeApi();
  const io = await testIo(api);
  const r = await run(["login", SERVER, "--token", TOKEN, "--json"], io);
  expect(r.code, r.stderr).toBe(0);
  return { api, io };
}

function out(r: { stdout: string }) {
  return JSON.parse(r.stdout);
}

function errOf(r: { stderr: string }) {
  return JSON.parse(r.stderr).error;
}

describe("login / whoami / logout", () => {
  it("login --token checks the token, stores it 0600 and sets the default server", async () => {
    const { io } = await signedIn();
    const paths = resolvePaths(io.env, io.home, "linux");
    expect((await stat(credentialsPath(paths))).mode & 0o777).toBe(0o600);
    const who = await run(["whoami", "--json"], io);
    expect(who.code).toBe(0);
    expect(out(who)).toMatchObject({ server: SERVER, user: { handle: "siyao" }, via: "token" });
    const human = await run(["whoami"], io);
    expect(human.stdout).toContain(`siyao on ${SERVER}`);
  });

  it("rejects a malformed or unknown token without saving it", async () => {
    const io = await testIo(new FakeApi());
    expect((await run(["login", SERVER, "--token", "nope", "--json"], io)).code).toBe(2);
    const unknown = await run(
      ["login", SERVER, "--token", `awiki_${"z".repeat(43)}`, "--json"],
      io,
    );
    expect(unknown.code).toBe(3);
    const who = await run(["whoami", "--server", SERVER, "--json"], io);
    expect(who.code).toBe(3);
    expect(errOf(who).next).toEqual([`awiki login ${SERVER}`]);
  });

  it("browser login polls until approved and never needs a password", async () => {
    const api = new FakeApi();
    api.pollsUntilApproved = 3;
    const io = await testIo(api, { stdoutIsTTY: true });
    const r = await run(["login", SERVER, "--json"], io);
    expect(r.code, r.stderr).toBe(0);
    expect(io.opened).toEqual([`${SERVER}/cli/KQ7M-4TRD`]);
    expect(io.logs.join("\n")).toContain("KQ7M-4TRD");
    expect(api.requests.filter((q) => q.path.endsWith("/auth/cli/poll"))).toHaveLength(3);
    expect(JSON.stringify(api.requests.map((q) => q.body))).not.toContain("password");
  });

  it("browser login reports a denial as forbidden", async () => {
    const api = new FakeApi();
    api.cliLogin = "denied";
    const r = await run(["login", SERVER, "--no-browser", "--json"], await testIo(api));
    expect(r.code).toBe(4);
    expect(errOf(r).code).toBe("forbidden");
  });

  it("logout --revoke revokes the token on the server and forgets it", async () => {
    const { api, io } = await signedIn();
    const r = await run(["logout", "--revoke", "--json"], io);
    expect(out(r)).toEqual({ server: SERVER, signed_out: true, revoked: true });
    expect(api.tokens.get(TOKEN)?.revoked_at).not.toBeNull();
    expect((await run(["whoami", "--json"], io)).code).toBe(3);
  });

  it("AWIKI_TOKEN works without a login", async () => {
    const io = await testIo(new FakeApi());
    io.env.AWIKI_TOKEN = TOKEN;
    io.env.AWIKI_URL = SERVER;
    expect((await run(["whoami", "--json"], io)).code).toBe(0);
  });
});

describe("token", () => {
  it("creates, lists and revokes tokens", async () => {
    const { api, io } = await signedIn();
    const created = await run(
      [
        "token",
        "create",
        "--name",
        "ci",
        "--scopes",
        "read,write",
        "--expires-in",
        "30d",
        "--json",
      ],
      io,
    );
    expect(created.code, created.stderr).toBe(0);
    const body = out(created);
    expect(body.secret).toMatch(/^awiki_/);
    const sent = api.requests.find((q) => q.method === "POST" && q.path.endsWith("/tokens"));
    expect(sent?.body).toMatchObject({
      name: "ci",
      scopes: ["read", "write"],
      expires_at: io.now() + 30 * 86_400_000,
    });
    expect(sent?.headers.get("idempotency-key")).toBeTruthy();

    const list = out(await run(["token", "list", "--json"], io));
    expect(list.items.map((t: { name: string }) => t.name)).toContain("ci");
    const revoked = await run(["token", "revoke", body.token.id, "--json"], io);
    expect(out(revoked)).toEqual({ revoked: body.token.id });
  });

  it("validates arguments before calling the server", async () => {
    const { io } = await signedIn();
    expect(errOf(await run(["token", "create", "--json"], io)).message).toContain("needs a name");
    expect(
      errOf(await run(["token", "create", "--name", "x", "--scopes", "root", "--json"], io))
        .message,
    ).toContain("Unknown scope");
    expect(errOf(await run(["token", "revoke", "abc", "--json"], io)).code).toBe(
      "invalid_argument",
    );
  });
});

describe("publish", () => {
  async function withFile(content = "<h1>Q4</h1>") {
    const env = await signedIn();
    await writeFile(join(env.io.cwd, "report.html"), content);
    return env;
  }

  it("creates a page, binds the file and keeps a base copy", async () => {
    const { api, io } = await withFile();
    const r = await run(
      ["publish", "report.html", "--title", "Q4", "--note", "first draft", "--json"],
      io,
    );
    expect(r.code, r.stderr).toBe(0);
    const res = out(r);
    expect(res.unchanged).toBe(false);
    expect(res.version.number).toBe(1);
    const sent = api.requests.find((q) => q.method === "POST" && q.path.endsWith("/pages"));
    expect(sent?.body).toMatchObject({ content: "<h1>Q4</h1>", title: "Q4", note: "first draft" });
    expect(sent?.body?.provenance).toMatchObject({ source: "report.html" });
    expect(sent?.headers.get("idempotency-key")).toBeTruthy();
    const paths = resolvePaths(io.env, io.home, "linux");
    expect(await readFile(baseCopyPath(paths, res.version.sha256), "utf8")).toBe("<h1>Q4</h1>");
    const human = await run(["publish", "report.html"], io);
    expect(human.stdout).toMatch(/^unchanged \(v1\) {2}http:\/\/wiki\.test\/p\/pg_/);
  });

  it("republishes a bound file on its base and reports unchanged content", async () => {
    const { io } = await withFile();
    await run(["publish", "report.html", "--json"], io);
    const same = out(await run(["publish", "report.html", "--json"], io));
    expect(same.unchanged).toBe(true);
    await writeFile(join(io.cwd, "report.html"), "<h1>Q4 v2</h1>");
    const v2 = out(await run(["publish", "report.html", "--json"], io));
    expect(v2.version).toMatchObject({ number: 2, base: { number: 1 } });
  });

  it("refuses to overwrite someone else's version: exit 6 with next steps, then --force", async () => {
    const { api, io } = await withFile();
    const first = out(await run(["publish", "report.html", "--json"], io));
    api.publishAsOther(first.page.id, "<h1>their edit</h1>");
    await writeFile(join(io.cwd, "report.html"), "<h1>my edit</h1>");
    const conflict = await run(["publish", "report.html", "--json"], io);
    expect(conflict.code).toBe(6);
    const error = errOf(conflict);
    expect(error.code).toBe("conflict");
    expect(error.request_id).toBe("req_0000000000aa");
    expect(error.next[0]).toBe("awiki pull report.html");
    expect(error.next).toContain("awiki publish report.html --force");
    const human = await run(["publish", "report.html"], io);
    expect(human.stderr).toContain("next:\n  awiki pull report.html");

    const forced = out(await run(["publish", "report.html", "--force", "--json"], io));
    expect(forced.version).toMatchObject({ number: 3, forced: true });
  });

  it("--dry-run shows the plan and writes nothing", async () => {
    const { api, io } = await withFile();
    const r = out(await run(["publish", "report.html", "--dry-run", "--json"], io));
    expect(r).toMatchObject({
      dry_run: true,
      action: "create",
      server: SERVER,
      page: null,
      size: 11,
    });
    expect(api.pages.size).toBe(0);
  });

  it("--stdin with --page needs a base, accepts a number, and resolves awiki:// addresses", async () => {
    const { io } = await withFile();
    const first = out(await run(["publish", "report.html", "--slug", "q4", "--json"], io));
    io.readStdin = async () => "<h1>from stdin</h1>";
    const noBase = await run(["publish", "--stdin", "--page", first.page.id, "--json"], io);
    expect(noBase.code).toBe(2);
    expect(errOf(noBase).message).toContain("needs a base version");
    const withBase = await run(
      ["publish", "--stdin", "--page", "awiki://siyao/q4", "--base", "1", "--json"],
      io,
    );
    expect(withBase.code, withBase.stderr).toBe(0);
    expect(out(withBase).version.number).toBe(2);
    expect(out(withBase).binding).toBeNull();
  });

  it("retries a busy server with the same idempotency key and publishes once", async () => {
    const { api, io } = await withFile();
    api.failNext = { count: 2, status: 503 };
    const r = await run(["publish", "report.html", "--json"], io);
    expect(r.code, r.stderr).toBe(0);
    const posts = api.requests.filter((q) => q.method === "POST" && q.path.endsWith("/pages"));
    expect(posts).toHaveLength(3);
    expect(new Set(posts.map((q) => q.headers.get("idempotency-key"))).size).toBe(1);
    expect(api.pages.size).toBe(1);
  });

  it("validates input before publishing", async () => {
    const { io } = await withFile();
    const cases: Array<[string[], number, string]> = [
      [["publish"], 2, "Give a file"],
      [["publish", "missing.html"], 5, "No such file"],
      [["publish", "report.html", "--kind", "app"], 2, "--kind"],
      [["publish", "report.html", "--visibility", "secret"], 2, "--visibility"],
      [["publish", "report.html", "--visibility", "password"], 2, "awiki share"],
      [["publish", "report.html", "--provenance", "all"], 2, "--provenance"],
      [["publish", "report.html", "--page", "./other.html"], 2, "not a file"],
    ];
    for (const [argv, code, message] of cases) {
      const r = await run([...argv, "--json"], io);
      expect(r.code, argv.join(" ")).toBe(code);
      expect(errOf(r).message, argv.join(" ")).toContain(message);
    }
  });

  it("needs a login", async () => {
    const io = await testIo(new FakeApi());
    await writeFile(join(io.cwd, "a.md"), "# a");
    const r = await run(["publish", "a.md", "--server", SERVER, "--json"], io);
    expect(r.code).toBe(3);
    expect(errOf(r).next).toEqual([`awiki login ${SERVER}`]);
  });
});
