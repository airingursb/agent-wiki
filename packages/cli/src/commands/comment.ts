/**
 * `awiki comments`, `awiki comment` and `awiki react` (§11.4, D32). Bodies,
 * quotes and names are written by other people: human output wraps them with
 * `wrapUntrusted`, `--json` marks them with `untrustedField` (hard rule 8).
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Anchor,
  AwikiError,
  describeAnchor,
  hintAnchor,
  isId,
  isReactionName,
  linesOf,
  pageText,
  parseAnchor,
  REACTIONS,
  searchBudget,
  untrustedField,
  wrapUntrusted,
} from "@awiki/core";
import type { List } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { anchorOut, type Handoff, handoffOut, personOut } from "../marked.js";
import { resolvePage } from "../target.js";
import { type Picture, savePictures } from "./comment-pictures.js";

export const COMMENTS_FLAGS = {
  open: "boolean",
  state: "string",
  limit: "string",
  cursor: "string",
  file: "string",
  images: "string",
  password: "string",
} as const;
export const COMMENT_FLAGS = {
  body: "string",
  quote: "string",
  element: "string",
  parent: "string",
  version: "string",
  delete: "string",
  resolve: "string",
  reopen: "string",
  note: "string",
  handoff: "boolean",
  password: "string",
} as const;
export const REACT_FLAGS = { remove: "boolean" } as const;

interface UserRef {
  handle: string;
  display_name: string;
}
export interface Comment {
  id: string;
  thread_id: string;
  parent_id: string | null;
  author: UserRef;
  body: string;
  anchor?: Anchor;
  anchor_version?: { id: string; number: number };
  state?: "open" | "resolved";
  resolved?: { by: UserRef; note: string | null; at: number } | null;
  reactions: { name: string; count: number; mine: boolean }[];
  created_at: number;
  edited_at: number | null;
  deleted: boolean;
  /** Threads only: the latest handoff (§11.5). */
  handoff?: Handoff | null;
}
export interface Thread extends Comment {
  replies: Comment[];
  /** Still in the live version; null when the server can't tell (D17). */
  found_in_live?: boolean | null;
}

/** `--json`: every field written by others is marked untrusted. */
export function commentOut(c: Comment, page: string) {
  const source = `comment ${c.id} on ${page}`;
  const out: Record<string, unknown> = {
    ...c,
    author: personOut(c.author),
    body: untrustedField(c.body, source),
  };
  if (c.anchor) {
    out.anchor = anchorOut(c.anchor, `${source} anchor`);
    out.anchor_text = untrustedField(describeAnchor(c.anchor), `${source} anchor`);
  }
  if (c.resolved) {
    out.resolved = {
      ...c.resolved,
      by: personOut(c.resolved.by),
      note: c.resolved.note === null ? null : untrustedField(c.resolved.note, `${source} note`),
    };
  }
  if (c.handoff) out.handoff = handoffOut(c.handoff);
  return out;
}

function reactionsLine(c: Comment): string {
  return c.reactions.length
    ? `  [${c.reactions.map((r) => `${r.name}×${r.count}`).join(" ")}]`
    : "";
}

/** Plain-text threads, for wrapping as one untrusted block. */
export function threadsText(
  threads: Thread[],
  sources?: SourceLines,
  pictures?: Map<string, Picture | null>,
): string {
  const lines: string[] = [];
  const who = (c: Comment) => `@${c.author.handle} (${c.author.display_name})`;
  const body = (c: Comment) => (c.deleted ? "[deleted]" : c.body);
  for (const t of threads) {
    const v = t.anchor_version ? ` on v${t.anchor_version.number}` : "";
    const at = sources?.lines.get(t.id);
    lines.push(
      `● ${t.id} ${t.state ?? "open"}${v}: ${describeAnchor(t.anchor ?? { type: "page" })}${
        t.found_in_live === false ? " (no longer in the live version)" : ""
      }${at ? ` [${sources?.file}:${at.start}${at.end > at.start ? `-${at.end}` : ""}]` : ""}`,
    );
    lines.push(`  ${who(t)}: ${body(t)}${reactionsLine(t)}`);
    const picture = pictures?.get(t.id);
    if (picture)
      lines.push(`  picture${picture.part === "whole" ? " (whole image)" : ""}: ${picture.file}`);
    for (const r of t.replies) lines.push(`    ↳ ${r.id} ${who(r)}: ${body(r)}${reactionsLine(r)}`);
    if (t.resolved) {
      lines.push(
        `  resolved by @${t.resolved.by.handle}${t.resolved.note ? `: ${t.resolved.note}` : ""}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

/** Thread id → lines of the local source file that hold its anchor (§11.4). */
export interface SourceLines {
  file: string;
  lines: Map<string, { start: number; end: number }>;
}

/** `--file report.html`: finds each text, element or image anchor in the file as it is now. */
async function sourceLines(ctx: Ctx, file: string, threads: Thread[]): Promise<SourceLines> {
  const source = await readFile(resolve(ctx.io.cwd, file), "utf8").catch(() => {
    throw new AwikiError("invalid_argument", `Can't read ${file}.`, {
      hint: "--file takes the local HTML or Markdown source of the page.",
      details: { field: "file", reason: "unreadable" },
    });
  });
  const page = pageText(/\.(md|markdown)$/i.test(file) ? "md" : "html", source);
  const budget = searchBudget();
  const lines: SourceLines["lines"] = new Map();
  for (const t of threads) {
    const hit = t.anchor ? hintAnchor(page, t.anchor, budget).source : null;
    if (hit) lines.set(t.id, linesOf(source, hit));
  }
  return { file, lines };
}

/** `awiki comments <page> [--open | --state …] [--file <source>] [--images <dir>]`. */
export async function comments(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(
    ctx,
    args.positionals[0],
    stringFlag(args, "server"),
    stringFlag(args, "password"),
  );
  const state = boolFlag(args, "open") ? "open" : (stringFlag(args, "state") ?? "all");
  if (!["open", "resolved", "all"].includes(state)) {
    throw new AwikiError("invalid_argument", "--state must be open, resolved or all.");
  }
  const res = await t.client.request<List<Thread>>(
    "GET",
    `/pages/${encodeURIComponent(t.page)}/comments`,
    {
      query: {
        state,
        limit: stringFlag(args, "limit") ?? 200,
        cursor: stringFlag(args, "cursor"),
        found_in_live: "true",
      },
    },
  );
  const file = stringFlag(args, "file");
  const sources = file ? await sourceLines(ctx, file, res.body.items) : undefined;
  const images = stringFlag(args, "images");
  const pictures = images ? await savePictures(ctx, t.client, res.body.items, images) : undefined;
  const items = res.body.items.map((th) => ({
    ...commentOut(th, t.page),
    replies: th.replies.map((r) => commentOut(r, t.page)),
    ...(sources
      ? {
          source: sources.lines.has(th.id)
            ? { file: sources.file, lines: sources.lines.get(th.id) }
            : null,
        }
      : {}),
    ...(pictures?.has(th.id) ? { picture: pictures.get(th.id) } : {}),
  }));
  const human = res.body.items.length
    ? wrapUntrusted(threadsText(res.body.items, sources, pictures), `${t.page} comments`) +
      (res.body.next_cursor
        ? `\nmore: awiki comments ${t.page} --cursor ${res.body.next_cursor}`
        : "")
    : state === "open"
      ? "No open comments."
      : "No comments.";
  return emit(ctx, { page: t.page, items, next_cursor: res.body.next_cursor }, human);
}

/** `--element "table.metrics tr:nth-child(3)"` → an element anchor; the tag comes from the selector. */
export function elementAnchor(css: string): Anchor {
  const last =
    css
      .trim()
      .split(/\s*[\s>+~]\s*/)
      .pop() ?? "";
  const tag = /^([a-z][a-z0-9-]*)/i.exec(last)?.[1]?.toLowerCase();
  const anchor = tag ? parseAnchor({ type: "element", css: css.trim(), tag }) : null;
  if (!anchor) {
    throw new AwikiError("invalid_argument", `Can't anchor to "${css}".`, {
      hint: "Use a CSS selector whose last part starts with a tag name, like `table.metrics tr:nth-child(3)`.",
    });
  }
  return anchor;
}

async function bodyOf(ctx: Ctx, args: ParsedArgs): Promise<string> {
  const raw = stringFlag(args, "body");
  const text = raw === "-" ? await ctx.io.readStdin() : raw;
  if (!text?.trim()) {
    throw new AwikiError(
      "invalid_argument",
      "Give the comment with --body (or --body - to read stdin).",
      {
        details: { field: "body", reason: "missing" },
      },
    );
  }
  return text;
}

function commentId(raw: string | undefined, flag: string): string {
  if (!raw || !isId("comment", raw)) {
    throw new AwikiError("invalid_argument", `${flag} needs a comment id (cm_…).`, {
      next: ["awiki comments <page>"],
    });
  }
  return raw;
}

/**
 * `awiki comment <page> --body …` (new thread or reply), `comment edit <cm_>`,
 * `comment --delete|--resolve|--reopen <cm_>`.
 */
export async function comment(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);

  for (const [flag, verb] of [
    ["delete", "Deleted"],
    ["resolve", "Resolved"],
    ["reopen", "Reopened"],
  ] as const) {
    const raw = stringFlag(args, flag);
    if (raw === undefined) continue;
    const id = commentId(raw, `--${flag}`);
    if (flag === "delete") {
      await client.request("DELETE", `/comments/${id}`);
      return emit(ctx, { deleted: id }, `${verb} ${id}.`);
    }
    const note = stringFlag(args, "note");
    const res = await client.request<Comment>("POST", `/comments/${id}/${flag}`, {
      ...(flag === "resolve" && note ? { body: { note } } : {}),
    });
    return emit(ctx, commentOut(res.body, res.body.thread_id), `${verb} thread ${res.body.id}.`);
  }

  if (args.positionals[0] === "edit") {
    const id = commentId(args.positionals[1], "comment edit");
    const res = await client.request<Comment>("PATCH", `/comments/${id}`, {
      body: { body: await bodyOf(ctx, args) },
    });
    return emit(ctx, commentOut(res.body, id), `Edited ${id}.`);
  }

  const t = await resolvePage(
    ctx,
    args.positionals[0],
    stringFlag(args, "server"),
    stringFlag(args, "password"),
  );
  const text = await bodyOf(ctx, args);
  const parent = stringFlag(args, "parent");
  const quote = stringFlag(args, "quote");
  const element = stringFlag(args, "element");
  if (quote && element)
    throw new AwikiError("invalid_argument", "Give --quote or --element, not both.");
  const req: Record<string, unknown> = { body: text };
  if (parent) {
    if (quote || element) {
      throw new AwikiError("invalid_argument", "Replies take no --quote or --element.", {
        hint: "The anchor belongs to the thread's first comment.",
      });
    }
    req.parent_id = commentId(parent, "--parent");
  } else {
    if (quote) {
      if (quote.length > 1000)
        throw new AwikiError("invalid_argument", "--quote is at most 1000 characters.");
      req.anchor = { type: "text", quote: { exact: quote } };
    }
    if (element) req.anchor = elementAnchor(element);
    const v =
      stringFlag(args, "version") ??
      (t.version ? ("number" in t.version ? String(t.version.number) : t.version.id) : undefined);
    if (v) req.version = v;
  }
  const res = await t.client.request<Comment>(
    "POST",
    `/pages/${encodeURIComponent(t.page)}/comments`,
    {
      body: req,
      idempotent: true,
    },
  );
  const where = res.body.anchor ? ` ${describeAnchor(res.body.anchor)}` : "";
  if (boolFlag(args, "handoff")) {
    // Hand the new thread (or the thread replied to) to the page author's agent (§11.5).
    const note = stringFlag(args, "note");
    const ho = await t.client.request<{ id: string; target: { user: { handle: string } } }>(
      "POST",
      `/comments/${res.body.thread_id}/handoffs`,
      { body: note ? { note } : {}, idempotent: true },
    );
    return emit(
      ctx,
      { ...commentOut(res.body, t.page), handoff: { id: ho.body.id, state: "pending" } },
      `Commented ${res.body.id}${where}; handed to @${ho.body.target.user.handle}'s agent (${ho.body.id}).`,
    );
  }
  return emit(
    ctx,
    commentOut(res.body, t.page),
    parent
      ? `Replied ${res.body.id} in thread ${res.body.thread_id}.`
      : `Commented ${res.body.id}${where}.`,
  );
}

/** `awiki react <cm_> <name> [--remove]`. */
export async function react(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [rawId, name] = args.positionals;
  const id = commentId(rawId, "react");
  if (!isReactionName(name)) {
    throw new AwikiError("invalid_argument", `Reactions are ${REACTIONS.join(", ")}.`, {
      next: [`awiki react ${id} +1`],
    });
  }
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  const remove = boolFlag(args, "remove");
  await client.request(
    remove ? "DELETE" : "PUT",
    `/comments/${id}/reactions/${encodeURIComponent(name)}`,
  );
  return emit(
    ctx,
    { comment: id, reaction: name, reacted: !remove },
    remove ? `Took back ${name} on ${id}.` : `Reacted ${name} on ${id}.`,
  );
}
