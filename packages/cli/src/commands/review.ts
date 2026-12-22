/**
 * `awiki review` (§11.7): notes on a local draft before it is published. A
 * small server runs in the background, one per draft; `wait`, `resolve`,
 * `status` and `stop` find it through a file in the state directory. The
 * server package is imported lazily, as for `awiki server`.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AwikiError, isAwikiError, wrapUntrusted } from "@awiki/core";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { ApiClient } from "../client.js";
import { type Ctx, emit, type Output } from "../context.js";
import { agentFromEnv, clientString } from "../provenance.js";
import { readJson, writeJson } from "../store.js";
import { type Comment, commentOut, type Thread, threadsText } from "./comment.js";

export const REVIEW_FLAGS = {
  port: "string",
  "no-open": "boolean",
  foreground: "boolean",
  timeout: "string",
  takeover: "boolean",
  note: "string",
  file: "string",
} as const;

/** A running review, as other commands find it. Holds its key, so mode 0600. */
interface Entry {
  file: string;
  url: string;
  key: string;
  pid: number;
  started_at: number;
}
interface Status {
  file: string;
  page: string;
  draft: number;
  owner: string | null;
  started_at: number;
  notes: { open: number; resolved: number; new: number };
}
interface Running {
  entry: Entry;
  status: Status;
  client: ApiClient;
}

const VERBS = new Set(["wait", "resolve", "status", "stop"]);
/** The longest one server-side wait may be. */
const MAX_WAIT_S = 25;
const START_TIMEOUT_MS = 15_000;

const registryDir = (ctx: Ctx) => join(ctx.paths.stateDir, "reviews");
const entryPath = (ctx: Ctx, file: string) =>
  join(registryDir(ctx), `${createHash("sha256").update(file).digest("hex").slice(0, 16)}.json`);

async function draftPath(ctx: Ctx, raw: string): Promise<string> {
  const path = resolve(ctx.io.cwd, raw);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) {
    const page = /^(pg_|awiki:|https?:)/.test(raw);
    throw new AwikiError(
      "invalid_argument",
      page ? "awiki review works on a local file." : `No file at ${raw}.`,
      {
        ...(page ? { hint: "Get the page's source first, then review that file." } : {}),
        next: page ? [`awiki content ${raw} --out draft.html`, "awiki review draft.html"] : [],
        details: { field: "file", reason: page ? "not_a_file" : "missing" },
      },
    );
  }
  return realpath(path);
}

const clientOf = (ctx: Ctx, e: Entry) =>
  new ApiClient({
    server: e.url,
    token: e.key,
    fetch: ctx.io.fetch,
    sleep: ctx.io.sleep,
    userAgent: clientString(),
  });

/** The entry's server if it answers for this file; a dead entry is removed. */
async function probe(ctx: Ctx, path: string): Promise<Running | null> {
  const entry = await readJson<Entry | null>(path, null).catch(() => null);
  if (!entry) return null;
  try {
    // No retries here: a refused connection means it is gone.
    const res = await ctx.io.fetch(`${entry.url}/api/v1/review/status`, {
      headers: { authorization: `Bearer ${entry.key}` },
      signal: AbortSignal.timeout(3_000),
    });
    const status = (await res.json()) as Status;
    if (res.ok && status.file === entry.file)
      return { entry, status, client: clientOf(ctx, entry) };
  } catch {
    // Not running.
  }
  await rm(path, { force: true });
  return null;
}

async function allRunning(ctx: Ctx): Promise<Running[]> {
  const names = await readdir(registryDir(ctx)).catch(() => [] as string[]);
  const found = await Promise.all(
    names.filter((n) => n.endsWith(".json")).map((n) => probe(ctx, join(registryDir(ctx), n))),
  );
  return found.filter((r) => r !== null);
}

const noReview = (file?: string) =>
  new AwikiError(
    "not_found",
    file ? `No review is running for ${file}.` : "No review is running.",
    {
      next: [`awiki review ${file ?? "<file>"}`],
    },
  );

/** The review of the named draft, or the only one running. */
async function pick(ctx: Ctx, raw: string | undefined): Promise<Running> {
  if (raw !== undefined) {
    const found = await probe(ctx, entryPath(ctx, await draftPath(ctx, raw)));
    if (!found) throw noReview(raw);
    return found;
  }
  const all = await allRunning(ctx);
  if (all.length > 1) {
    throw new AwikiError("invalid_argument", "Several reviews are running; say which file.", {
      next: all.map((r) => `awiki review status ${JSON.stringify(r.entry.file)}`),
      details: { field: "file", reason: "ambiguous" },
    });
  }
  if (!all[0]) throw noReview();
  return all[0];
}

const browserUrl = (e: Entry) => `${e.url}/?key=${e.key}`;

function statusOut(r: Running, extra: Record<string, unknown> = {}) {
  return { ...r.status, url: browserUrl(r.entry), pid: r.entry.pid, ...extra };
}
const describe = (r: Running) =>
  `${r.entry.file}: ${r.status.notes.open} open (${r.status.notes.new} new), ${r.status.notes.resolved} resolved\n  ${browserUrl(r.entry)}`;

/** Runs the review server in this process until it is stopped. */
async function serveReview(ctx: Ctx, file: string, port: number): Promise<Output> {
  const mod = await import("@awiki/server/review").catch((err: unknown) => {
    throw new AwikiError("unavailable", "The awiki server isn't installed with this CLI.", {
      hint: "Install the full `awiki` package (it includes the server).",
      details: { reason: "server_missing", cause: String((err as Error).message ?? err) },
    });
  });
  const running = await mod.startReview({ file, port }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EADDRINUSE") throw err;
    throw new AwikiError("invalid_argument", `Port ${port} is in use.`, {
      hint: "Leave out --port to use a free one.",
      details: { field: "port", reason: "in_use" },
    });
  });
  const path = entryPath(ctx, file);
  const entry: Entry = {
    file,
    url: running.url,
    key: running.key,
    pid: process.pid,
    started_at: Date.now(),
  };
  await writeJson(path, entry, 0o600);
  void ctx.io.waitForShutdown?.().then(() => running.close());
  await running.stopped;
  // Only ours: a newer review of the same file may have replaced it.
  const now = await readJson<Entry | null>(path, null).catch(() => null);
  if (now?.key === entry.key) await rm(path, { force: true });
  return emit(ctx, { state: "stopped", file }, `Review of ${file} stopped.`);
}

/** Starts the server in the background and waits until it answers. */
async function start(ctx: Ctx, file: string, port: string | undefined): Promise<Running> {
  if (!ctx.io.startDetached) {
    throw new AwikiError("internal", "awiki review can't start a background process here.", {
      hint: "Run it with --foreground.",
    });
  }
  const log = `${entryPath(ctx, file)}.log`;
  let exited = false;
  const child = await ctx.io.startDetached(
    ["review", file, "--foreground", "--json", ...(port ? ["--port", port] : [])],
    log,
  );
  void child.exited.then(() => {
    exited = true;
  });
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const up = await probe(ctx, entryPath(ctx, file));
    if (up) {
      await rm(log, { force: true }).catch(() => {});
      return up;
    }
    if (exited || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  // The child prints one JSON error line; pass it on as our own.
  const said = (await readFile(log, "utf8").catch(() => "")).trim().split("\n").pop() ?? "";
  let error: { code?: string; message?: string; hint?: string } = {};
  try {
    error = (JSON.parse(said) as { error?: typeof error }).error ?? {};
  } catch {
    // Not from us: keep the generic message.
  }
  throw new AwikiError(
    error.code === "invalid_argument" ? "invalid_argument" : "unavailable",
    error.message ?? "The review server didn't start.",
    { hint: error.hint ?? `See ${log}.` },
  );
}

function portOf(args: ParsedArgs): number {
  const raw = stringFlag(args, "port");
  const port = raw === undefined ? 0 : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new AwikiError("invalid_argument", "--port must be a port number.");
  return port;
}

async function open(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const raw = args.positionals[0];
  if (!raw) {
    throw new AwikiError("invalid_argument", "Which file? Give a local HTML or Markdown file.", {
      next: ["awiki review draft.html"],
    });
  }
  const file = await draftPath(ctx, raw);
  const port = portOf(args);
  if (boolFlag(args, "foreground")) return serveReview(ctx, file, port);
  const existing = await probe(ctx, entryPath(ctx, file));
  const r = existing ?? (await start(ctx, file, port ? String(port) : undefined));
  if (!boolFlag(args, "no-open")) ctx.io.openUrl(browserUrl(r.entry));
  const next = [
    `awiki review wait ${JSON.stringify(raw)} --json`,
    `awiki review stop ${JSON.stringify(raw)}`,
  ];
  return emit(
    ctx,
    statusOut(r, { started: !existing, next }),
    `${existing ? "Already reviewing" : "Reviewing"} ${raw} at\n  ${browserUrl(r.entry)}\nSelect text and write notes; the page reloads when the file changes.\nnext:\n${next.map((n) => `  ${n}`).join("\n")}`,
  );
}

const threadOut = (t: Thread, file: string) => ({
  ...commentOut(t, file),
  replies: t.replies.map((r) => commentOut(r, file)),
});

/** `awiki review wait [<file>] [--timeout <s>] [--takeover]`: exit 8 when nothing arrived. */
async function wait(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const raw = args.positionals[1];
  const r = await pick(ctx, raw);
  const total = Number(stringFlag(args, "timeout") ?? 50);
  if (!Number.isFinite(total) || total < 0)
    throw new AwikiError("invalid_argument", "--timeout must be a number of seconds.");
  const session = agentFromEnv(ctx.io.env)?.session;
  let waited = 0;
  let takeover = boolFlag(args, "takeover");
  for (;;) {
    const timeout = Math.min(MAX_WAIT_S, total - waited);
    const res = await r.client.request<(Status & { threads: Thread[] }) | null>(
      "POST",
      "/review/wait",
      { body: { ...(session ? { session } : {}), timeout, takeover } },
    );
    if (res.status === 200 && res.body) {
      const { threads, ...status } = res.body;
      const next = [
        `edit ${r.entry.file}`,
        ...threads.map((t) => `awiki review resolve ${t.id} --note "<what you changed>"`),
        "awiki review wait --json",
      ];
      return emit(
        ctx,
        { ...status, notes: threads.map((t) => threadOut(t, r.entry.file)), next },
        `${wrapUntrusted(threadsText(threads), `${r.entry.file} review notes`)}\nnext:\n${next.map((n) => `  ${n}`).join("\n")}`,
      );
    }
    takeover = false;
    waited += timeout;
    if (waited >= total) {
      const next = ["awiki review wait --json"];
      return {
        ...emit(
          ctx,
          { file: r.entry.file, notes: [], waited_s: waited, next },
          `No new notes in ${waited} s.`,
        ),
        code: 8,
      };
    }
  }
}

async function resolveNotes(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const ids = args.positionals.slice(1);
  if (!ids.length || ids.some((id) => !id.startsWith("cm_"))) {
    throw new AwikiError("invalid_argument", "Give the note ids to resolve (cm_…).", {
      next: ["awiki review status --json"],
    });
  }
  const r = await pick(ctx, stringFlag(args, "file"));
  const note = stringFlag(args, "note");
  const done: Comment[] = [];
  for (const id of ids) {
    const res = await r.client.request<Comment>(
      "POST",
      `/comments/${encodeURIComponent(id)}/resolve`,
      {
        body: note ? { note } : {},
      },
    );
    done.push(res.body);
  }
  return emit(
    ctx,
    { file: r.entry.file, resolved: done.map((c) => commentOut(c, r.entry.file)) },
    `Resolved ${done.map((c) => c.id).join(", ")}.`,
  );
}

async function status(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const raw = args.positionals[1];
  const running = raw ? [await pick(ctx, raw)] : await allRunning(ctx);
  const items = [];
  const human: string[] = [];
  for (const r of running) {
    const res = await r.client.request<{ items: Thread[] }>(
      "GET",
      `/pages/${r.status.page}/comments`,
    );
    const open = res.body.items.filter((t) => t.state === "open");
    items.push(statusOut(r, { threads: open.map((t) => threadOut(t, r.entry.file)) }));
    human.push(describe(r));
    if (open.length) human.push(wrapUntrusted(threadsText(open), `${r.entry.file} review notes`));
  }
  return emit(ctx, { items }, human.join("\n") || "No review is running.");
}

async function stop(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const r = await pick(ctx, args.positionals[1]);
  await r.client.request("POST", "/review/stop");
  await rm(entryPath(ctx, r.entry.file), { force: true });
  const { open: left } = r.status.notes;
  return emit(
    ctx,
    { stopped: r.entry.file, notes: r.status.notes },
    `Stopped reviewing ${r.entry.file}.${left ? ` ${left} open note${left > 1 ? "s" : ""} kept in .awiki-review/.` : ""}`,
  );
}

export async function review(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const verb = args.positionals[0] ?? "";
  if (!VERBS.has(verb)) return open(ctx, args);
  try {
    if (verb === "wait") return await wait(ctx, args);
    if (verb === "resolve") return await resolveNotes(ctx, args);
    if (verb === "status") return await status(ctx, args);
    return await stop(ctx, args);
  } catch (err) {
    // Stopped under us (Ctrl-C, `review stop` elsewhere): the same answer either way.
    if (isAwikiError(err) && (err.code === "gone" || err.code === "unavailable")) throw noReview();
    throw err;
  }
}
