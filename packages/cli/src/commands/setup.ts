/**
 * `awiki setup skills` (§17.2): installs the guides in `packages/skills` for
 * the coding agents on this computer. Each installed folder carries a stamp
 * with the CLI version and file hashes, so an update never overwrites a guide
 * someone wrote or changed themselves.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AwikiError, VERSION } from "@awiki/core";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { writeAtomic, writeJson } from "../store.js";
import { setupHooks } from "./setup-hooks.js";

export const SETUP_FLAGS = {
  agent: "string",
  "dry-run": "boolean",
  link: "boolean",
  force: "boolean",
  uninstall: "boolean",
} as const;

/** In the repo (`packages/cli/dist/commands`) and in the npm package (`dist/commands`). */
const SOURCES = ["../../../skills", "../../lib/skills"].map((p) =>
  fileURLToPath(new URL(p, import.meta.url)),
);
const STAMP = ".awiki.json";

interface Agent {
  name: string;
  title: string;
  /** Exists when the agent is installed. */
  home: string;
  skills: string;
}

function agents(ctx: Ctx): Agent[] {
  const at = (...p: string[]) => join(ctx.io.home, ...p);
  const claude = ctx.io.env.CLAUDE_CONFIG_DIR || at(".claude");
  return [
    { name: "claude", title: "Claude Code", home: claude, skills: join(claude, "skills") },
    // Codex reads the shared user directory, not ~/.codex/skills.
    { name: "codex", title: "Codex", home: at(".codex"), skills: at(".agents", "skills") },
    { name: "cursor", title: "Cursor", home: at(".cursor"), skills: at(".cursor", "skills") },
  ];
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function sourceDir(): Promise<string> {
  for (const dir of SOURCES) if (await exists(join(dir, "awiki-publish", "SKILL.md"))) return dir;
  throw new AwikiError("unavailable", "This awiki doesn't include the agent guides.", {
    hint: "Install the `awiki` npm package, or run it from a checkout of the repository.",
    details: { reason: "skills_missing" },
  });
}

type Files = Map<string, Buffer>;
/** Relative path (with /) → bytes, without our stamp. */
async function filesOf(dir: string): Promise<Files> {
  const out: Files = new Map();
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    const rel = relative(dir, path).split(sep).join("/");
    if (rel !== STAMP) out.set(rel, await readFile(path));
  }
  return out;
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const hashes = (files: Files) => Object.fromEntries([...files].map(([p, b]) => [p, sha(b)]).sort());
const sameHashes = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([p, h]) => b[p] === h);

type Action = "install" | "update" | "unchanged" | "skip";
interface Plan {
  skill: string;
  path: string;
  action: Action;
  linked: boolean;
  /** Version of the installed guide, when there is one of ours. */
  from: string | null;
  reason: string | null;
}

/** What to do with one skill folder, without doing it. */
async function plan(
  source: string,
  target: string,
  skill: string,
  o: { link: boolean; force: boolean },
): Promise<Plan> {
  const path = join(target, skill);
  const from = join(source, skill);
  const p = (action: Action, x: Partial<Plan> = {}): Plan => ({
    skill,
    path,
    action,
    linked: o.link,
    from: null,
    reason: null,
    ...x,
  });
  const info = await lstat(path).catch(() => null);
  if (!info) return p("install");
  if (info.isSymbolicLink()) {
    const real = await realpath(path).catch(() => null);
    if (real === (await realpath(from))) return p(o.link ? "unchanged" : "update");
    return o.force ? p("update") : p("skip", { reason: "links to another folder" });
  }
  const stamp = await readFile(join(path, STAMP), "utf8")
    .then((t) => JSON.parse(t) as { version: string; files: Record<string, string> })
    .catch(() => null);
  if (!stamp?.files) return o.force ? p("update") : p("skip", { reason: "not installed by awiki" });
  const now = hashes(await filesOf(path));
  if (!sameHashes(now, stamp.files) && !o.force)
    return p("skip", { from: stamp.version, reason: "changed since it was installed" });
  const fresh = hashes(await filesOf(from));
  const current = sameHashes(now, fresh) && stamp.version === VERSION && !o.link;
  return p(current ? "unchanged" : "update", { from: stamp.version });
}

async function apply(source: string, p: Plan): Promise<void> {
  if (p.action !== "install" && p.action !== "update") return;
  const from = join(source, p.skill);
  await rm(p.path, { recursive: true, force: true });
  if (p.linked) {
    await mkdir(join(p.path, ".."), { recursive: true });
    await symlink(from, p.path, "dir");
    return;
  }
  const files = await filesOf(from);
  for (const [rel, bytes] of files) await writeAtomic(join(p.path, ...rel.split("/")), bytes);
  await writeJson(join(p.path, STAMP), { version: VERSION, files: hashes(files) });
}

async function chosen(ctx: Ctx, want: string | undefined): Promise<Agent[]> {
  const all = agents(ctx);
  if (want === "all") return all;
  if (want !== undefined) {
    const one = all.find((a) => a.name === want);
    if (one) return [one];
    throw new AwikiError("invalid_argument", `Unknown agent: ${want}.`, {
      hint: `--agent takes ${all.map((a) => a.name).join(", ")} or all.`,
      details: { field: "agent", reason: "unknown" },
    });
  }
  const here: Agent[] = [];
  for (const a of all) if (await exists(a.home)) here.push(a);
  if (here.length) return here;
  throw new AwikiError("not_found", "Found no supported coding agent on this computer.", {
    hint: `Looked for ${all.map((a) => `${a.title} (${a.home})`).join(", ")}.`,
    next: ["awiki setup skills --agent claude"],
  });
}

/** `awiki setup skills [--agent <name>] [--dry-run] [--link] [--force]`, `awiki setup hooks …`. */
export async function setup(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [what, extra] = args.positionals;
  if (what === "hooks" && extra === undefined) return setupHooks(ctx, args);
  if (what !== "skills" || extra !== undefined) {
    throw new AwikiError("invalid_argument", "awiki setup can set up: skills, hooks.", {
      next: ["awiki setup skills --dry-run", "awiki setup hooks --dry-run"],
    });
  }
  if (boolFlag(args, "uninstall")) {
    throw new AwikiError("invalid_argument", "--uninstall is for `awiki setup hooks`.", {
      hint: "To remove the guides, delete their folders.",
    });
  }
  const dry = boolFlag(args, "dry-run");
  const o = { link: boolFlag(args, "link"), force: boolFlag(args, "force") };
  const targets = await chosen(ctx, stringFlag(args, "agent"));
  const source = await sourceDir();
  const names = (await readdir(source, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  const done: { agent: string; dir: string; skills: Plan[] }[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  for (const a of targets) {
    const skills: Plan[] = [];
    lines.push(`${a.title} (${a.skills})`);
    for (const name of names) {
      const p = await plan(source, a.skills, name, o);
      if (!dry) await apply(source, p);
      skills.push(p);
      const was = p.from && p.from !== VERSION ? ` (was ${p.from})` : "";
      lines.push(`  ${p.action.padEnd(9)} ${name}${was}${p.reason ? `: ${p.reason}` : ""}`);
      if (p.action === "skip")
        warnings.push(`${p.path} was left alone: ${p.reason}. --force replaces it.`);
      if (dry && p.action === "update" && p.from && p.from !== VERSION)
        warnings.push(`${p.path} is from awiki ${p.from}; this is ${VERSION}.`);
    }
    done.push({ agent: a.name, dir: a.skills, skills });
  }
  const changed = done.some((d) =>
    d.skills.some((s) => s.action === "install" || s.action === "update"),
  );
  for (const w of warnings) lines.push(`warning: ${w}`);
  if (changed)
    lines.push(
      dry ? "Nothing written (--dry-run)." : "Start a new agent session to pick up the guides.",
    );
  return emit(ctx, { version: VERSION, dry_run: dry, agents: done, warnings }, lines.join("\n"));
}
