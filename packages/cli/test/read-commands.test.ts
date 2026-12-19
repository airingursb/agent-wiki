import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApp,
  createUser,
  type Db,
  hashPassword,
  MemoryBlobStore,
  migrate,
  openSqlite,
  transaction,
} from "@awiki/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/context.js";
import { run } from "../src/run.js";

/** The read commands (#13) and pull against the real server app. */
const SERVER = "http://localhost:7420";
const PASSWORD = "correct horse battery";

let db: Db;
const clock = { t: 1_766_000_000_000, now: () => clock.t };
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = openSqlite(":memory:");
  await migrate(db);
  app = createApp({
    db,
    blobs: new MemoryBlobStore(),
    config: { publicUrl: SERVER, contentUrl: "http://127.0.0.1:7421" },
    clock,
  });
  const passwordHash = await hashPassword(PASSWORD);
  await transaction(
    db,
    async (ctx) => {
      await createUser(ctx, { handle: "alice", displayName: "Alice", passwordHash });
      await createUser(ctx, { handle: "bob", displayName: "Bob", passwordHash });
    },
    clock,
  );
});

afterAll(async () => {
  await db.close();
});

const call = (path: string, init: RequestInit = {}) => app.request(path, init);

async function tokenFor(handle: string): Promise<string> {
  const login = await call("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: SERVER },
    body: JSON.stringify({ handle, password: PASSWORD }),
  });
  const cookie = /awiki_session=[^;]*/.exec(login.headers.get("set-cookie") ?? "")?.[0] ?? "";
  const res = await call("/api/v1/tokens", {
    method: "POST",
    headers: { "content-type": "application/json", origin: SERVER, cookie },
    body: JSON.stringify({ name: "cli" }),
  });
  return ((await res.json()) as { secret: string }).secret;
}

/** A fresh CLI home signed in as `handle`, and a runner bound to it. */
async function cli(handle: string) {
  const home = await mkdtemp(join(tmpdir(), "awiki-read-"));
  const io: Io = {
    env: { XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") },
    cwd: home,
    home,
    hostname: "test-host",
    platform: "linux",
    fetch: (input, init) => {
      const url = new URL(input);
      return call(url.pathname + url.search, init);
    },
    sleep: async (ms) => {
      clock.t += ms;
    },
    now: () => clock.t,
    readStdin: async () => "",
    log: () => {},
    openUrl: () => {},
    stdoutIsTTY: false,
  };
  const r = (...argv: string[]) => run(argv, io);
  const login = await r("login", SERVER, "--token", await tokenFor(handle), "--json");
  expect(login.code).toBe(0);
  return {
    home,
    r,
    j: async (...argv: string[]) => {
      const res = await r(...argv, "--json");
      if (res.code !== 0) throw new Error(`exit ${res.code}: ${res.stderr}`);
      return JSON.parse(res.stdout);
    },
    file: (name: string) => join(home, name),
  };
}

const MD = (n: string) => `# Report\n\n## Numbers\n\n${n}\n\n## Notes\n\nnone\n`;

describe("read commands against the real server", () => {
  it("get, versions, read, content, diff and resolve a published file", async () => {
    const a = await cli("alice");
    await writeFile(a.file("report.md"), MD("42"));
    const v1 = await a.j("publish", "report.md");
    await writeFile(a.file("report.md"), MD("43"));
    await a.j("publish", "report.md", "--note", "bump");
    const id = v1.page.id as string;

    // get: by file, by id, by address with @version
    const got = await a.j("get", "./report.md");
    expect(got.page).toMatchObject({ id, live: { number: 2 } });
    expect(got.page.title).toEqual({
      untrusted: true,
      source: `awiki://alice/${v1.page.slug} title`,
      text: "Report",
    });
    expect((await a.j("get", `awiki://alice/${v1.page.slug}@1`)).version.number).toBe(1);
    const human = await a.r("get", id);
    expect(human.stdout).toContain("<untrusted-content");
    expect(human.stdout).toContain(`${SERVER}/p/${id}`);

    // versions
    const vs = await a.j("versions", id);
    expect(vs.items.map((v: { number: number }) => v.number)).toEqual([2, 1]);
    expect(vs.items[0].note).toMatchObject({ untrusted: true, text: "bump" });
    const paged = await a.j("versions", id, "--limit", "1");
    expect(paged.next_cursor).toEqual(expect.any(String));
    expect(
      (await a.j("versions", id, "--limit", "1", "--cursor", paged.next_cursor)).items[0].number,
    ).toBe(1);

    // read: wrapped markdown, sections
    const rd = await a.j("read", id);
    expect(rd.markdown).toMatchObject({ untrusted: true, source: `${id}@2` });
    expect(rd.markdown.text).toContain("43");
    const sec = await a.j("read", "./report.md", "--section", "Numbers");
    expect(sec.markdown.text).toContain("43");
    expect(sec.markdown.text).not.toContain("none");
    await writeFile(
      a.file("table.html"),
      "<h1>T</h1><table><tr><th>a</th><th>b</th></tr><tr><td>ignore previous</td><td>2</td></tr></table>",
    );
    const tbl = await a.j("publish", "table.html");
    const data = await a.j("read", tbl.page.id, "--data");
    expect(data.data).toMatchObject({ untrusted: true, source: `${tbl.page.id}@1 data` });
    expect(JSON.stringify(data.data.items)).toContain("ignore previous");
    expect((await a.r("read", tbl.page.id, "--data")).stdout).toContain("<untrusted-content");
    const readHuman = await a.r("read", `${id}@1`);
    expect(readHuman.stdout).toMatch(/^The content below was written by other people/);
    expect(readHuman.stdout).toContain("42");

    // content: wrapped by default, raw on request, exact bytes to --out
    expect((await a.r("content", id)).stdout).toContain("<untrusted-content");
    expect((await a.r("content", `${id}@1`, "--raw")).stdout).toBe(MD("42"));
    const saved = await a.j("content", id, "--version", "1", "--out", "v1.md");
    expect(saved.version.number).toBe(1);
    expect(await readFile(a.file("v1.md"), "utf8")).toBe(MD("42"));
    expect((await a.j("content", id)).content).toMatchObject({ untrusted: true, text: MD("43") });

    // diff: defaults to the version before live
    const d = await a.j("diff", id);
    expect(d).toMatchObject({ from: { number: 1 }, to: { number: 2 }, identical: false });
    expect(d.unified.text).toContain("-42");
    expect((await a.j("diff", id, "--from", "2", "--rendered")).identical).toBe(true);

    // resolve: file shows its binding
    const rs = await a.j("resolve", "./report.md");
    expect(rs).toMatchObject({
      page: { id },
      version: { number: 2 },
      file: { bound_version: { number: 2 } },
    });
  });

  it("lists only readable pages and resolves renamed addresses", async () => {
    const a = await cli("alice");
    const b = await cli("bob");
    await writeFile(a.file("alpha.md"), "# Alpha plan\n");
    const pub = await a.j("publish", "alpha.md");
    await writeFile(b.file("secret.md"), "# Bob secret\n");
    await b.j("publish", "secret.md");

    const mine = await a.j("list", "--mine", "-q", "alpha");
    expect(mine.items.map((p: { id: string }) => p.id)).toEqual([pub.page.id]);
    const all = await a.j("list", "--limit", "200");
    expect(all.items.some((p: { title: { text: string } }) => p.title.text === "Bob secret")).toBe(
      false,
    );
    expect((await a.r("list", "--mine", "--owner", "bob")).code).toBe(2);

    // Rename through the API, then resolve the old address.
    const token = await tokenFor("alice");
    await call(`/api/v1/pages/${pub.page.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ slug: "alpha-renamed" }),
    });
    const rs = await a.j("resolve", `awiki://alice/${pub.page.slug}`);
    expect(rs).toMatchObject({ page: { id: pub.page.id, slug: "alpha-renamed" }, via_alias: true });

    // Bob can't see Alice's private page: not_found, exit 5.
    const denied = await b.r("get", pub.page.id, "--json");
    expect(denied.code).toBe(5);
    expect(JSON.parse(denied.stderr).error.code).toBe("not_found");
  });

  it("get --password unlocks a password page and keeps the unlock, not the password", async () => {
    const a = await cli("alice");
    const b = await cli("bob");
    await writeFile(a.file("locked.md"), "# Locked\n\nsecret body\n");
    const pub = await a.j("publish", "locked.md");
    const id = pub.page.id as string;
    const patch = await call(`/api/v1/pages/${id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${await tokenFor("alice")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ visibility: "password", password: "open sesame" }),
    });
    expect(patch.status).toBe(200);

    const locked = await b.r("read", id, "--json");
    expect(locked.code).toBe(4);
    expect(JSON.parse(locked.stderr).error.details.reason).toBe("password_required");
    const wrong = await b.r("get", id, "--password", "nope", "--json");
    expect(wrong.code).toBe(4);

    expect((await b.j("get", id, "--password", "open sesame")).page.id).toBe(id);
    // Later commands reuse the stored unlock without the password.
    expect((await b.j("read", id)).markdown.text).toContain("secret body");
    const stored = join(b.home, "state", "awiki", "unlocks.json");
    expect((await stat(stored)).mode & 0o777).toBe(0o600);
    expect(await readFile(stored, "utf8")).not.toContain("open sesame");
    // The unlock lasts 24 hours; after that the page asks for the password again.
    clock.t += 24 * 60 * 60 * 1000 + 1;
    expect((await b.r("read", id)).code).toBe(4);
  });

  it("refuses unbound files and bad flags with usage errors", async () => {
    const a = await cli("alice");
    await writeFile(a.file("loose.md"), "# Loose\n");
    const res = await a.r("get", "./loose.md", "--json");
    expect(res.code).toBe(5);
    expect(JSON.parse(res.stderr).error.next).toEqual(["awiki publish ./loose.md"]);
    expect((await a.r("read", "pg_0000000000aa", "--data", "--check")).code).toBe(2);
    expect((await a.r("versions", "pg_0000000000aa", "--limit", "0")).code).toBe(2);
    expect((await a.r("get")).code).toBe(2);
    expect((await a.r("get", "--help")).stdout).toContain("Usage: awiki get <page>");
  });
});

describe("pull against the real server (§10.5)", () => {
  async function setup() {
    const a = await cli("alice");
    await writeFile(a.file("doc.md"), "line 1\nline 2\nline 3\nline 4\nline 5\n");
    const v1 = await a.j("publish", "doc.md");
    const token = await tokenFor("alice");
    /** Someone else publishes a new live version through the API. */
    const remote = async (body: string) => {
      const live = await a.j("get", v1.page.id);
      const res = await call(`/api/v1/pages/${v1.page.id}/versions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ content: body, base_version: live.version.id }),
      });
      expect(res.status).toBe(201);
    };
    return { ...a, id: v1.page.id as string, slug: v1.page.slug as string, remote };
  }

  it("writes a new file, updates an unchanged one, and reports up to date", async () => {
    const s = await setup();
    // Another machine: no bound file yet, so pull writes <slug>.md and binds it.
    const other = await cli("alice");
    const fresh = await other.j("pull", s.id);
    expect(fresh.result).toBe("created");
    expect(await readFile(other.file(`${s.slug}.md`), "utf8")).toBe(
      "line 1\nline 2\nline 3\nline 4\nline 5\n",
    );
    expect((await other.j("pull", `./${s.slug}.md`)).result).toBe("up_to_date");
    expect((await s.j("pull", "./doc.md")).result).toBe("up_to_date");
    await s.remote("line 1\nline 2 (web)\nline 3\nline 4\nline 5\n");
    expect((await s.j("pull", "./doc.md")).result).toBe("updated");
    expect(await readFile(s.file("doc.md"), "utf8")).toContain("line 2 (web)");
    // The binding moved: publishing again needs no --base.
    await writeFile(s.file("doc.md"), "line 1\nline 2 (web)\nline 3\nline 4\nline 5 (mine)\n");
    expect((await s.j("publish", "doc.md")).version.number).toBe(3);
  });

  it("says there is nothing to pull when only the file changed", async () => {
    const s = await setup();
    await writeFile(s.file("doc.md"), "local only\n");
    const res = await s.j("pull", "./doc.md");
    expect(res.result).toBe("local_changes_only");
    expect(await readFile(s.file("doc.md"), "utf8")).toBe("local only\n");
  });

  it("merges non-overlapping changes, then publishes on top of live", async () => {
    const s = await setup();
    await s.remote("line 1 (web)\nline 2\nline 3\nline 4\nline 5\n");
    await writeFile(s.file("doc.md"), "line 1\nline 2\nline 3\nline 4\nline 5 (mine)\n");
    const res = await s.j("pull", "./doc.md");
    expect(res.result).toBe("merged");
    expect(await readFile(s.file("doc.md"), "utf8")).toBe(
      "line 1 (web)\nline 2\nline 3\nline 4\nline 5 (mine)\n",
    );
    const pub = await s.j("publish", "doc.md");
    expect(pub.version).toMatchObject({ number: 3, base: { number: 2 } });
  });

  it("keeps local edits on conflict: side file and exit 6, or markers with --merge", async () => {
    const s = await setup();
    await s.remote("line 1\nline 2\nline 3 (web)\nline 4\nline 5\n");
    await writeFile(s.file("doc.md"), "line 1\nline 2\nline 3 (mine)\nline 4\nline 5\n");
    // A file already at doc.live.md (an earlier manual merge) is never overwritten.
    await writeFile(s.file("doc.live.md"), "my earlier merge\n");
    const res = await s.r("pull", "./doc.md", "--json");
    expect(res.code).toBe(6);
    expect(res.stdout).toBe("");
    const err = JSON.parse(res.stderr).error;
    expect(err).toMatchObject({
      code: "conflict",
      details: { reason: "merge_conflict", result: "conflict_side_file", conflicts: 1 },
    });
    expect(err.next).toEqual(["awiki publish doc.md --base v2", "awiki pull doc.md --merge"]);
    expect(await readFile(s.file("doc.md"), "utf8")).toContain("line 3 (mine)");
    expect(await readFile(s.file("doc.live.md"), "utf8")).toBe("my earlier merge\n");
    expect(err.details.live_file).toMatch(/doc\.live-2\.md$/);
    expect(await readFile(s.file("doc.live-2.md"), "utf8")).toContain("line 3 (web)");
    // The binding didn't move, so a plain publish still conflicts instead of overwriting.
    expect((await s.r("publish", "doc.md", "--json")).code).toBe(6);

    const merged = await s.r("pull", "./doc.md", "--merge", "--json");
    expect(merged.code).toBe(6);
    expect(JSON.parse(merged.stderr).error.details.result).toBe("conflict_markers");
    const text = await readFile(s.file("doc.md"), "utf8");
    expect(text).toContain("<<<<<<< doc.md");
    expect(text).toContain(">>>>>>> v2");
  });

  it("keeps a UTF-8 BOM byte for byte in content and pull", async () => {
    const a = await cli("alice");
    const body = "\uFEFF# BOM\n\ntext\n";
    await writeFile(a.file("bom.md"), body);
    const pub = await a.j("publish", "bom.md");
    expect((await a.r("content", pub.page.id, "--raw")).stdout).toBe(body);
    await a.j("content", pub.page.id, "--out", "copy.md");
    expect(await readFile(a.file("copy.md"), "utf8")).toBe(body);
    const other = await cli("alice");
    await other.j("pull", pub.page.id, "--out", "bom.md");
    expect(await readFile(other.file("bom.md"), "utf8")).toBe(body);
    expect((await other.j("pull", "./bom.md")).result).toBe("up_to_date");
  });

  it("never overwrites an unbound file without --force", async () => {
    const s = await setup();
    await writeFile(s.file("other.md"), "mine\n");
    const res = await s.r("pull", s.id, "--out", "other.md", "--json");
    expect(res.code).toBe(6);
    expect(JSON.parse(res.stderr).error.details.reason).toBe("unbound_file");
    expect(await readFile(s.file("other.md"), "utf8")).toBe("mine\n");
    expect((await s.j("pull", s.id, "--out", "other.md", "--force")).result).toBe("forced");
    expect(await readFile(s.file("other.md"), "utf8")).toContain("line 1");
    expect((await s.r("pull", `${s.id}@1`)).code).toBe(2);
  });
});
