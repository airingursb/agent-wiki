import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePaths } from "../src/paths.js";
import {
  agentFromEnv,
  collectProvenance,
  relativeCwd,
  stripCredentials,
} from "../src/provenance.js";

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "awiki-prov-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("remote", "add", "origin", "https://user:secret@example.com/team/repo.git");
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs", "report.html"), "<h1>x</h1>");
  git("add", ".");
  git("commit", "-qm", "init");
  return dir;
}

describe("provenance", () => {
  it("by default hashes the host, keeps paths relative and strips git credentials", async () => {
    const dir = await repo();
    const paths = resolvePaths({}, join(dir, ".home"));
    const p = await collectProvenance({
      mode: "default",
      env: {},
      cwd: join(dir, "docs"),
      source: "report.html",
      hostname: "alice-laptop",
      paths,
    });
    expect(p.client).toMatch(/^awiki\/\S+ node\/\S+ \S+-\S+$/);
    expect(p.host).toMatch(/^h_[0-9a-f]{16}$/);
    expect(p.host).not.toContain("alice");
    expect(p.cwd).toBe("docs");
    expect(p.source).toBe("report.html");
    expect(p.git?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(p.git?.dirty).toBe(false);
    expect(p.git?.remote).toBe("https://example.com/team/repo.git");
    const again = await collectProvenance({
      mode: "default",
      env: {},
      cwd: dir,
      hostname: "alice-laptop",
      paths,
    });
    expect(again.host).toBe(p.host);
  });

  it("marks a repo with uncommitted changes as dirty", async () => {
    const dir = await repo();
    await writeFile(join(dir, "docs", "report.html"), "<h1>changed</h1>");
    const p = await collectProvenance({
      mode: "default",
      env: {},
      cwd: dir,
      source: "docs/report.html",
      hostname: "h",
      paths: resolvePaths({}, join(dir, ".home")),
    });
    expect(p.git?.dirty).toBe(true);
  });

  it("`full` sends raw values and `none` only client and agent", async () => {
    const dir = await repo();
    const paths = resolvePaths({}, join(dir, ".home"));
    const full = await collectProvenance({
      mode: "full",
      env: {},
      cwd: dir,
      source: "docs/report.html",
      hostname: "alice-laptop",
      paths,
    });
    expect(full.host).toBe("alice-laptop");
    expect(full.cwd).toBe(dir);
    const none = await collectProvenance({
      mode: "none",
      env: { AWIKI_AGENT_SESSION: "s1" },
      cwd: dir,
      source: "docs/report.html",
      hostname: "h",
      paths,
    });
    expect(Object.keys(none).sort()).toEqual(["agent", "client"]);
  });

  it("outside a repo uses the directory name only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "awiki-nogit-"));
    const p = await collectProvenance({
      mode: "default",
      env: {},
      cwd: dir,
      hostname: "h",
      paths: resolvePaths({}, dir),
    });
    expect(p.cwd).toBe(dir.split("/").pop());
    expect(p.git).toBeUndefined();
  });

  it.each([
    [{ AWIKI_AGENT_SESSION: "s1", CLAUDE_SESSION_ID: "c1" }, { session: "s1" }],
    [
      { AWIKI_AGENT_SESSION: "s1", AWIKI_AGENT_NAME: "bot" },
      { name: "bot", session: "s1" },
    ],
    [{ CLAUDE_SESSION_ID: "c1" }, { name: "claude-code", session: "c1" }],
    [{ CODEX_SESSION_ID: "x1" }, { name: "codex", session: "x1" }],
    [{}, undefined],
  ])("agent from %j", (env, expected) => {
    expect(agentFromEnv(env)).toEqual(expected);
  });

  it.each([
    ["https://u:p@host/r.git", "https://host/r.git"],
    ["https://host/r.git", "https://host/r.git"],
    ["git@github.com:team/r.git", "git@github.com:team/r.git"],
  ])("stripCredentials(%s)", (raw, expected) => {
    expect(stripCredentials(raw)).toBe(expected);
  });

  it.each([
    ["/r/docs", "/r", "docs"],
    ["/r", "/r", "."],
    ["/elsewhere/x", "/r", "x"],
    ["/a/b", undefined, "b"],
  ])("relativeCwd(%s, %s)", (cwd, root, expected) => {
    expect(relativeCwd(cwd, root)).toBe(expected);
  });
});
