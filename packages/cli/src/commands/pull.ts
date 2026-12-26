/**
 * `awiki pull <page>` (§10.5): bring a local file up to the live version
 * without ever clobbering local edits. The table in §10.5 is the spec:
 *
 * | Local state                                  | Result                              |
 * | no file (or a new --out path)                | write live, bind                    |
 * | file unchanged since its binding             | overwrite with live, rebind         |
 * | file changed, live unchanged                 | nothing to pull                     |
 * | both changed                                 | 3-way merge; clean → write, rebind; |
 * |                                              | conflicts → `<file>.live.<ext>` and |
 * |                                              | exit 6, or markers with --merge     |
 * | --force                                      | overwrite with live                 |
 */
import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { AwikiError, merge3 } from "@awiki/core";
import type { Page, Version } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { baseCopyPath, bindingKey, getBinding, saveBaseCopy, saveBinding } from "../bindings.js";
import { normalizeServer } from "../config.js";
import { type Ctx, emit, type Output } from "../context.js";
import { bodyText, resolvePage } from "../target.js";
import { inlineAgain } from "./asset.js";

export const PULL_FLAGS = { out: "string", force: "boolean", merge: "boolean" } as const;

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

type PullResult = "created" | "updated" | "up_to_date" | "local_changes_only" | "merged" | "forced";
// Conflicts are errors (exit 6, `conflict` on stderr) with details.result
// "conflict_markers" or "conflict_side_file".

export async function pull(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const ref = args.positionals[0];
  const t = await resolvePage(ctx, ref, stringFlag(args, "server"));
  if (t.version) {
    throw new AwikiError("invalid_argument", "pull always brings a file to the live version.", {
      hint: "To read an older version, use `awiki content <page>@<n> --out <file>`.",
      details: { field: "page", reason: "version" },
    });
  }
  const force = boolFlag(args, "force");
  const merge = boolFlag(args, "merge");

  const res = await t.client.request<{ page: Page; version: Version }>("GET", `/pages/${t.page}`);
  const { page, version: live } = res.body;
  if (live.kind === "app") {
    throw new AwikiError("invalid_argument", "A web app can't be pulled into a file.", {
      hint: "Its build comes from its source. To publish on top of someone else's build, use --base or --force.",
      next: [`awiki versions ${t.page}`],
      details: { field: "page", reason: "app" },
    });
  }
  const raw = await t.client.requestRaw("GET", `/pages/${t.page}/content`, {
    query: { version: live.id },
  });
  const liveText = await bodyText(raw);

  // Which file: --out, the selector's file, else <slug>.<ext> in the current directory.
  const outFlag = stringFlag(args, "out");
  const path = outFlag
    ? resolve(ctx.io.cwd, outFlag)
    : t.file
      ? t.file.key
      : resolve(ctx.io.cwd, `${page.slug}.${live.kind === "md" ? "md" : "html"}`);
  let key = await bindingKey(path, ctx.io.cwd);
  // Binding keys are real paths; show them relative to the real cwd (macOS /var → /private/var).
  const cwdReal = await realpath(ctx.io.cwd).catch(() => ctx.io.cwd);
  const binding = await getBinding(ctx.paths, key);
  if (
    binding &&
    (binding.page !== t.page || normalizeServer(binding.server) !== normalizeServer(t.server))
  ) {
    throw new AwikiError(
      "conflict",
      `${relative(cwdReal, key) || key} is bound to another page (${binding.page}).`,
      {
        hint: "Pull into another file with --out.",
        details: { reason: "bound_elsewhere", page: binding.page },
      },
    );
  }
  const local = await readIfExists(key);
  // The file's inline images stand where the version names their assets (D44).
  const asInFile = inlineAgain(local ?? "", binding?.inline_assets);
  const liveInFile = asInFile(liveText);

  /** Writes `text` to the file and binds it to the live version. */
  const writeAndBind = async (target: string, text: string, inline = true) => {
    await writeFile(target, text);
    // A new file has a real path only now (macOS /var → /private/var); bind under that.
    key = await bindingKey(target, ctx.io.cwd);
    await saveBaseCopy(ctx.paths, live.sha256, liveText);
    await saveBinding(ctx.paths, key, {
      server: t.server,
      page: t.page,
      version: { id: live.id, number: live.number },
      sha256: live.sha256,
      ...(inline && liveInFile !== liveText
        ? { source_sha256: sha256(liveInFile), inline_assets: binding?.inline_assets ?? {} }
        : {}),
      updated_at: ctx.io.now(),
    });
  };
  const done = (result: PullResult, human: string): Output =>
    emit(
      ctx,
      { result, file: key, page: t.page, version: { id: live.id, number: live.number } },
      human,
    );
  const shown = relative(cwdReal, key) || key;

  if (local === null) {
    await writeAndBind(key, liveText, false);
    return done("created", `wrote ${shown} (v${live.number})  ${page.url}`);
  }
  if (force) {
    await writeAndBind(key, liveText, false);
    return done("forced", `overwrote ${shown} with v${live.number}`);
  }
  if (!binding) {
    throw new AwikiError(
      "conflict",
      `${shown} exists and is not bound to ${t.page}; pull won't overwrite it.`,
      {
        hint: "Pull into another file with --out, or pass --force to overwrite it.",
        next: [`awiki pull ${t.page} --out ${basename(key, extname(key))}.live${extname(key)}`],
        details: { reason: "unbound_file" },
      },
    );
  }
  const localChanged = sha256(local) !== (binding.source_sha256 ?? binding.sha256);
  const liveChanged = binding.version.id !== live.id;

  if (!localChanged) {
    if (!liveChanged) return done("up_to_date", `${shown} is up to date (v${live.number}).`);
    await writeAndBind(key, liveInFile);
    return done("updated", `updated ${shown} v${binding.version.number} → v${live.number}`);
  }
  if (!liveChanged) {
    return done(
      "local_changes_only",
      `Nothing to pull: ${shown} has local changes and v${live.number} is still live. Publish them with \`awiki publish ${shown}\`.`,
    );
  }

  // Both changed: 3-way merge against the copy of the version the file was bound to.
  const base = await readIfExists(baseCopyPath(ctx.paths, binding.sha256));
  const result =
    base === null
      ? null
      : merge3(asInFile(base), local, liveInFile, {
          labels: { ours: shown, base: `v${binding.version.number}`, theirs: `v${live.number}` },
        });
  if (result?.clean) {
    await writeAndBind(key, result.text);
    return done(
      "merged",
      `merged v${live.number} into ${shown} with your changes. Review it, then \`awiki publish ${shown}\`.`,
    );
  }
  const conflicts = result?.conflicts.length ?? null;
  const version = { id: live.id, number: live.number };
  if (result && merge) {
    await writeAndBind(key, result.text);
    throw new AwikiError("conflict", `${conflicts} conflict(s) marked in ${shown}.`, {
      hint: `Resolve the conflict markers in ${shown}, then publish it.`,
      next: [`awiki publish ${shown}`],
      details: {
        reason: "merge_conflict",
        result: "conflict_markers",
        file: key,
        conflicts,
        version,
      },
    });
  }
  const sidePath = await writeSideFile(key, liveText);
  const sideShown = relative(cwdReal, sidePath) || sidePath;
  throw new AwikiError(
    "conflict",
    `${shown} and v${live.number} both changed${base === null ? " (no base copy to merge from)" : ` and conflict in ${conflicts} place(s)`}. Wrote the live version to ${sideShown}.`,
    {
      hint: `Merge ${sideShown} into ${shown} by hand, then publish on top of v${live.number}.`,
      next: [
        `awiki publish ${shown} --base v${live.number}`,
        ...(base === null ? [] : [`awiki pull ${shown} --merge`]),
      ],
      details: {
        reason: "merge_conflict",
        result: "conflict_side_file",
        file: key,
        live_file: sidePath,
        conflicts,
        version,
      },
    },
  );
}

/**
 * Writes the live version next to the file as `<name>.live<ext>`, never over
 * an existing file (it may hold an earlier manual merge): `.live-2`, `.live-3`, …
 */
async function writeSideFile(key: string, text: string): Promise<string> {
  const stem = join(dirname(key), basename(key, extname(key)));
  for (let n = 1; ; n++) {
    const candidate = `${stem}.live${n === 1 ? "" : `-${n}`}${extname(key)}`;
    try {
      await writeFile(candidate, text, { flag: "wx" });
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n >= 100) throw err;
    }
  }
}
