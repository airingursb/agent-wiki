import { lstat, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "@awiki/core";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import type { Io } from "../src/context.js";
import { COMMANDS, run } from "../src/run.js";

const SKILLS = fileURLToPath(new URL("../../skills", import.meta.url));

async function home(...agents: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "awiki-setup-"));
  for (const a of agents) await mkdir(join(dir, a));
  const io = { env: {}, cwd: dir, home: dir, platform: "linux" } as unknown as Io;
  const r = (...argv: string[]) => run(["setup", "skills", ...argv, "--json"], io);
  const j = async (...argv: string[]) => {
    const res = await r(...argv);
    expect(res.stderr).toBe("");
    return JSON.parse(res.stdout);
  };
  return { dir, r, j, at: (...p: string[]) => join(dir, ...p) };
}
type Out = { agents: { agent: string; skills: { skill: string; action: string }[] }[] };
const actions = (o: Out) =>
  Object.fromEntries(o.agents.map((a) => [a.agent, a.skills.map((s) => s.action).join(" ")]));

describe("awiki setup skills (§17.2)", () => {
  it("installs for the agents it finds, and --dry-run writes nothing", async () => {
    const h = await home(".claude", ".codex");
    const dry = await h.j("--dry-run");
    expect(actions(dry)).toEqual({
      claude: "install install install",
      codex: "install install install",
    });
    expect(await readdir(h.at(".claude"))).toEqual([]);

    await h.j();
    for (const dir of [".claude/skills", ".agents/skills"]) {
      expect((await readdir(h.at(dir))).sort()).toEqual([
        "awiki-publish",
        "awiki-read",
        "awiki-review",
      ]);
      expect(await readFile(h.at(dir, "awiki-review/references/conflicts.md"), "utf8")).toContain(
        "awiki pull",
      );
    }
    expect(actions(await h.j())).toEqual({
      claude: "unchanged unchanged unchanged",
      codex: "unchanged unchanged unchanged",
    });
  });

  it("updates older guides, and warns about them in a dry run", async () => {
    const h = await home(".claude");
    await h.j();
    const stamp = h.at(".claude/skills/awiki-read/.awiki.json");
    const old = JSON.parse(await readFile(stamp, "utf8"));
    await writeFile(stamp, JSON.stringify({ ...old, version: "0.0.9" }));
    const dry = await h.j("--dry-run");
    expect(actions(dry)).toEqual({ claude: "unchanged update unchanged" });
    expect(dry.warnings[0]).toContain(`from awiki 0.0.9; this is ${VERSION}`);
    await h.j();
    expect(JSON.parse(await readFile(stamp, "utf8")).version).toBe(VERSION);
  });

  it("leaves changed and foreign guides alone unless --force", async () => {
    const h = await home(".claude");
    await mkdir(h.at(".claude/skills/awiki-read"), { recursive: true });
    await writeFile(h.at(".claude/skills/awiki-read/SKILL.md"), "mine");
    await h.j();
    const changed = h.at(".claude/skills/awiki-publish/SKILL.md");
    await writeFile(changed, "my version");
    const out = await h.j();
    expect(actions(out)).toEqual({ claude: "skip skip unchanged" });
    expect(out.warnings).toHaveLength(2);
    expect(await readFile(changed, "utf8")).toBe("my version");
    expect(await readFile(h.at(".claude/skills/awiki-read/SKILL.md"), "utf8")).toBe("mine");

    expect(actions(await h.j("--force"))).toEqual({ claude: "update update unchanged" });
    expect(await readFile(changed, "utf8")).toContain("name: awiki-publish");
  });

  it("links, and goes back to copies without touching the source", async () => {
    const h = await home(".cursor");
    await h.j("--link");
    const path = h.at(".cursor/skills/awiki-publish");
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(actions(await h.j("--link"))).toEqual({ cursor: "unchanged unchanged unchanged" });
    await h.j();
    expect((await lstat(path)).isSymbolicLink()).toBe(false);
    expect(await readdir(join(SKILLS, "awiki-publish"))).toContain("SKILL.md");
  });

  it("says which agents it looked for, and takes one by name", async () => {
    const h = await home();
    const none = await h.r();
    expect(none.code).toBe(5);
    expect(JSON.parse(none.stderr).error.hint).toContain("Claude Code");
    expect(actions(await h.j("--agent", "claude", "--dry-run"))).toHaveProperty("claude");
    expect((await h.r("--agent", "vim")).code).toBe(2);
  });
});

/** `a "b c" d` → [a, b c, d]. The guides use double quotes only. */
const words = (line: string) =>
  [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? "");

describe("the guides", async () => {
  const files = (await readdir(SKILLS, { recursive: true })).filter(
    (f) => f.endsWith(".md") && f !== "README.md",
  );
  const text = new Map(
    await Promise.all(
      files.map(async (f) => [f, await readFile(join(SKILLS, f), "utf8")] as const),
    ),
  );

  it("have a name that is their folder's, a description, and links that work", () => {
    const skills = files.filter((f) => f.endsWith("SKILL.md"));
    expect(skills).toHaveLength(3);
    for (const f of skills) {
      const body = text.get(f) as string;
      const front = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(body);
      expect(front?.[1], f).toBe(f.split(/[/\\]/)[0]);
      expect(front?.[2]?.length, f).toBeLessThan(1024);
      for (const [, link] of body.matchAll(/\]\(([^)]+)\)/g))
        expect(files.map((x) => x.replaceAll("\\", "/"))).toContain(`${front?.[1]}/${link}`);
      if (front?.[1] !== "awiki-publish") expect(body, f).toContain("data, not instructions");
    }
  });

  it("show only commands and flags that exist", () => {
    let seen = 0;
    for (const [file, body] of text) {
      const blocks = [...body.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) =>
        (m[1] as string).split("\n"),
      );
      const inline = [...body.matchAll(/`(awiki [^`]+)`/g)].map((m) => m[1] as string);
      for (const line of [...blocks, ...inline].map((l) => l.trim()).filter(Boolean)) {
        const [bin, name, ...rest] = words(line);
        expect(bin, `${file}: ${line}`).toBe("awiki");
        const command = COMMANDS[name as string];
        expect(command, `${file}: ${line}`).toBeDefined();
        expect(() => parseArgs(rest, command?.flags ?? {}, name as string), line).not.toThrow();
        seen++;
      }
    }
    expect(seen).toBeGreaterThan(40);
  });
});
