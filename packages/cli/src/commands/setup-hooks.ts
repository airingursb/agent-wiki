/**
 * `awiki setup hooks` (§17.4): adds a session-start hook to the agents that
 * have one. Their settings files belong to the person: only our own entry is
 * added, found again or removed, and a file that isn't plain JSON is left
 * alone.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { AwikiError } from "@awiki/core";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { writeAtomic } from "../store.js";

/** How our entry is recognised, whatever else its command line holds. */
const MARK = "awiki hook session-start";
const TIMEOUT_S = 5;

interface HookAgent {
  name: string;
  title: string;
  home: string;
  file: string;
  /** Said once the hook is in. */
  note: string;
}

const hookAgents = (ctx: Ctx): HookAgent[] => {
  const claude = ctx.io.env.CLAUDE_CONFIG_DIR || join(ctx.io.home, ".claude");
  const codex = ctx.io.env.CODEX_HOME || join(ctx.io.home, ".codex");
  return [
    {
      name: "claude",
      title: "Claude Code",
      home: claude,
      file: join(claude, "settings.json"),
      note: "It runs in new sessions.",
    },
    {
      name: "codex",
      title: "Codex",
      home: codex,
      file: join(codex, "hooks.json"),
      note: "Codex asks you to review and trust it first.",
    },
  ];
};

/** Silent when awiki isn't installed any more, instead of an error in every session. */
const command = (platform: string) =>
  platform === "win32" ? MARK : `if command -v awiki >/dev/null 2>&1; then ${MARK}; fi`;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isOurs = (h: unknown) =>
  isObject(h) && typeof h.command === "string" && h.command.includes(MARK);

/** `hooks.SessionStart` without our entry, and without a group that held nothing else. */
function without(groups: unknown[]): unknown[] {
  return groups.flatMap((g) => {
    if (!isObject(g) || !Array.isArray(g.hooks) || !g.hooks.some(isOurs)) return [g];
    const rest = g.hooks.filter((h) => !isOurs(h));
    return rest.length ? [{ ...g, hooks: rest }] : [];
  });
}

type Action = "install" | "update" | "remove" | "unchanged" | "skip";
interface Change {
  agent: string;
  file: string;
  action: Action;
  reason: string | null;
}

async function change(
  a: HookAgent,
  platform: string,
  o: { uninstall: boolean; dry: boolean },
): Promise<Change> {
  const done = (action: Action, reason: string | null = null): Change => ({
    agent: a.name,
    file: a.file,
    action,
    reason,
  });
  // Settings are often links into a dotfiles folder: write the file, keep the link.
  const path = await realpath(a.file).catch(() => a.file);
  const text = await readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  let settings: unknown = {};
  if (text !== null && text.trim() !== "") {
    try {
      settings = JSON.parse(text);
    } catch {
      return done("skip", "not plain JSON");
    }
  }
  if (!isObject(settings)) return done("skip", "not a JSON object");
  const hooks = settings.hooks ?? {};
  const groups = isObject(hooks) ? (hooks.SessionStart ?? []) : null;
  if (!isObject(hooks) || !Array.isArray(groups))
    return done("skip", "its hooks have another shape");

  const others = without(groups);
  const had = JSON.stringify(others) !== JSON.stringify(groups);
  const entry = {
    hooks: [{ type: "command", command: command(platform), timeout: TIMEOUT_S }],
  };
  const next = o.uninstall ? others : [...others, entry];
  if (JSON.stringify(next) === JSON.stringify(groups)) return done("unchanged");
  if (!o.dry) {
    const { SessionStart: _, ...otherHooks } = hooks;
    const newHooks = next.length ? { ...hooks, SessionStart: next } : otherHooks;
    const { hooks: __, ...rest } = settings;
    const out = Object.keys(newHooks).length ? { ...settings, hooks: newHooks } : rest;
    const indent = /^([ \t]+)"/m.exec(text ?? "")?.[1] ?? "  ";
    const mode = await stat(path).then(
      (s) => s.mode & 0o777,
      () => 0o600,
    );
    await writeAtomic(path, `${JSON.stringify(out, null, indent)}\n`, mode);
  }
  return done(o.uninstall ? "remove" : had ? "update" : "install");
}

export async function setupHooks(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  if (boolFlag(args, "link") || boolFlag(args, "force")) {
    throw new AwikiError("invalid_argument", "--link and --force are for `awiki setup skills`.");
  }
  const o = { uninstall: boolFlag(args, "uninstall"), dry: boolFlag(args, "dry-run") };
  const all = hookAgents(ctx);
  const want = stringFlag(args, "agent");
  let targets = all;
  if (want !== undefined && want !== "all") {
    targets = all.filter((a) => a.name === want);
    if (!targets.length) {
      throw new AwikiError("invalid_argument", `awiki has no session hook for ${want}.`, {
        hint: "--agent takes claude, codex or all.",
        details: { field: "agent", reason: "unknown" },
      });
    }
  } else if (want === undefined) {
    const here = await Promise.all(
      all.map((a) =>
        stat(a.home).then(
          () => true,
          () => false,
        ),
      ),
    );
    targets = all.filter((_, i) => here[i]);
    if (!targets.length) {
      throw new AwikiError("not_found", "Found neither Claude Code nor Codex on this computer.", {
        hint: `Looked for ${all.map((a) => a.home).join(" and ")}.`,
        next: ["awiki setup hooks --agent claude"],
      });
    }
  }
  const agents: Change[] = [];
  const lines: string[] = [];
  for (const a of targets) {
    const c = await change(a, ctx.io.platform, o);
    agents.push(c);
    const added = c.action === "install" || c.action === "update";
    lines.push(
      `${c.action.padEnd(9)} ${a.title} (${a.file})${c.reason ? `: ${c.reason}` : ""}${added && !o.dry ? `. ${a.note}` : ""}`,
    );
  }
  if (o.dry) lines.push("Nothing written (--dry-run).");
  return emit(ctx, { dry_run: o.dry, command: command(ctx.io.platform), agents }, lines.join("\n"));
}
