/**
 * `awiki watch` and `awiki handoff` (§11.5, §11.6, #99): the loop that brings
 * a reader's comment to the agent session that wrote the page. Notes, thread
 * bodies and names are written by others: `--json` marks them with
 * `untrustedField`, human output wraps them (hard rule 8).
 */
import { AwikiError, isId, untrustedField, wrapUntrusted } from "@awiki/core";
import type { List } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import type { ApiClient } from "../client.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { agentFromEnv } from "../provenance.js";
import { resolvePage } from "../target.js";
import { type Comment, commentOut, type Thread, threadsText } from "./comment.js";

interface UserRef {
  id: string;
  handle: string;
  display_name: string;
}
export interface Handoff {
  id: string;
  page: string;
  thread: string;
  state: string;
  requested_by: UserRef;
  target: { user: UserRef; session: string | null };
  reserved_until: number | null;
  claim: { session: string | null; until: number } | null;
  note: string | null;
  agent_note: string | null;
  result_version: { id: string; number: number } | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export const WATCH_FLAGS = { once: "boolean", timeout: "string", page: "string" } as const;
export const HANDOFF_FLAGS = {
  note: "string",
  version: "string",
  "keep-open": "boolean",
  state: "string",
  role: "string",
  page: "string",
  limit: "string",
  cursor: "string",
} as const;

/** The longest one server-side wait may be (`POST /handoffs/watch`). */
const MAX_WAIT_S = 25;

/** `--json`: what people and agents wrote is marked untrusted. */
export function handoffOut(h: Handoff) {
  const src = `handoff ${h.id} on ${h.page}`;
  const user = (u: UserRef, what: string) => ({
    ...u,
    display_name: untrustedField(u.display_name, `${src} ${what}`),
  });
  return {
    ...h,
    requested_by: user(h.requested_by, "requester"),
    target: { ...h.target, user: user(h.target.user, "target") },
    note: h.note === null ? null : untrustedField(h.note, `${src} note`),
    agent_note: h.agent_note === null ? null : untrustedField(h.agent_note, `${src} agent note`),
  };
}

function line(h: Handoff): string {
  const v = h.result_version ? ` v${h.result_version.number}` : "";
  return `${h.id} ${h.state}${v} on ${h.page} thread ${h.thread} from @${h.requested_by.handle}`;
}

function handoffId(raw: string | undefined, what: string): string {
  if (!raw || !isId("handoff", raw)) {
    throw new AwikiError("invalid_argument", `${what} needs a handoff id (ho_…).`, {
      next: ["awiki handoff ls --json"],
    });
  }
  return raw;
}

/** What an agent runs next for a claimed handoff. */
export function nextFor(h: Handoff): string[] {
  return [
    `awiki handoff working ${h.id} --note "<what you are doing>"`,
    `awiki pull ${h.page}`,
    "awiki publish <file>",
    `awiki handoff done ${h.id} --version <N>`,
    `awiki handoff failed ${h.id} --note "<why>"`,
  ];
}

/** The thread a handoff is about, with its replies. */
async function threadOf(client: ApiClient, h: Handoff): Promise<Thread | null> {
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const res = await client.request<List<Thread>>("GET", `/pages/${h.page}/comments`, {
      query: { state: "all", limit: 200, cursor, found_in_live: "true" },
    });
    const found = res.body.items.find((t) => t.id === h.thread);
    if (found) return found;
    if (!res.body.next_cursor) return null;
    cursor = res.body.next_cursor;
  }
  return null;
}

async function signedIn(ctx: Ctx, args: ParsedArgs) {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  return client;
}

/**
 * `awiki watch [--once] [--timeout <s>] [--page <page>]`: waits for handoffs
 * that target you, claims each one, and prints it with its thread. Exit 8
 * when nothing arrived before the timeout (default 25 s).
 */
export async function watch(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const rawTimeout = stringFlag(args, "timeout") ?? String(MAX_WAIT_S);
  const total = Number(rawTimeout);
  if (!Number.isInteger(total) || total < 0) {
    throw new AwikiError("invalid_argument", "--timeout is a whole number of seconds.", {
      details: { field: "timeout", reason: "invalid" },
    });
  }
  const pageRef = stringFlag(args, "page");
  const target = pageRef ? await resolvePage(ctx, pageRef, stringFlag(args, "server")) : undefined;
  const client = target?.client ?? (await signedIn(ctx, args));
  const session = agentFromEnv(ctx.io.env)?.session;
  const once = boolFlag(args, "once");
  const lines: string[] = [];
  let count = 0;
  let waited = 0;
  for (;;) {
    const wait = Math.min(MAX_WAIT_S, Math.max(0, total - waited));
    const res = await client.request<Handoff | null>("POST", "/handoffs/watch", {
      body: {
        timeout: wait,
        ...(session ? { session: session.slice(0, 200) } : {}),
        ...(target ? { page: target.page } : {}),
      },
    });
    waited += wait;
    const h = res.status === 200 ? res.body : null;
    if (h) {
      count++;
      const thread = await threadOf(client, h);
      const out = ctx.json
        ? JSON.stringify({
            handoff: handoffOut(h),
            thread: thread
              ? {
                  ...commentOut(thread, h.page),
                  replies: thread.replies.map((r: Comment) => commentOut(r, h.page)),
                }
              : null,
            next: nextFor(h),
          })
        : [
            `Claimed ${line(h)}.`,
            thread ? wrapUntrusted(threadsText([thread]), `${h.page} thread ${h.thread}`) : "",
            h.note ? wrapUntrusted(h.note, `${h.id} note`) : "",
            "Next:",
            ...nextFor(h).map((n) => `  ${n}`),
          ]
            .filter(Boolean)
            .join("\n");
      if (ctx.io.print && !once) ctx.io.print(`${out}\n`);
      else lines.push(out);
      if (once) break;
      continue;
    }
    if (waited >= total) break;
  }
  if (count > 0) return { stdout: lines.length ? `${lines.join("\n")}\n` : "" };
  return {
    stdout: ctx.json
      ? `${JSON.stringify({ handoff: null, waited_s: total, next: ["awiki watch --json"] })}\n`
      : `No handoffs in ${total} s.\n`,
    code: 8,
  };
}

/**
 * `awiki handoff <cm_> [--note …]` hands a thread to the page author's agent;
 * `handoff ls|show|claim|working|done|failed` follow it through (§11.5).
 */
export async function handoff(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, id] = args.positionals;
  const client = await signedIn(ctx, args);
  const note = stringFlag(args, "note");

  if (sub && isId("comment", sub)) {
    const res = await client.request<Handoff>("POST", `/comments/${sub}/handoffs`, {
      body: note ? { note } : {},
      idempotent: true,
    });
    const h = res.body;
    return emit(
      ctx,
      { handoff: handoffOut(h) },
      `Handed thread ${h.thread} to @${h.target.user.handle}'s agent (${h.id}).`,
    );
  }

  if (sub === "ls") {
    const pageRef = stringFlag(args, "page");
    const page = pageRef
      ? (await resolvePage(ctx, pageRef, stringFlag(args, "server"))).page
      : undefined;
    const res = await client.request<List<Handoff>>("GET", "/handoffs", {
      query: {
        role: stringFlag(args, "role"),
        state: stringFlag(args, "state"),
        page,
        limit: stringFlag(args, "limit"),
        cursor: stringFlag(args, "cursor"),
      },
    });
    const items = res.body.items;
    const human = items.length
      ? items.map(line).join("\n") +
        (res.body.next_cursor ? `\nmore: awiki handoff ls --cursor ${res.body.next_cursor}` : "")
      : "No handoffs.";
    return emit(ctx, { items: items.map(handoffOut), next_cursor: res.body.next_cursor }, human);
  }

  if (sub === "show") {
    const h = (await client.request<Handoff>("GET", `/handoffs/${handoffId(id, "handoff show")}`))
      .body;
    const notes = [h.note && `note: ${h.note}`, h.agent_note && `agent: ${h.agent_note}`]
      .filter(Boolean)
      .join("\n");
    return emit(
      ctx,
      { handoff: handoffOut(h) },
      notes ? `${line(h)}\n${wrapUntrusted(notes, `${h.id} notes`)}` : line(h),
    );
  }

  if (sub === "claim") {
    const session = agentFromEnv(ctx.io.env)?.session;
    const res = await client.request<Handoff>(
      "POST",
      `/handoffs/${handoffId(id, "handoff claim")}/claim`,
      { body: session ? { session: session.slice(0, 200) } : {} },
    );
    return emit(
      ctx,
      { handoff: handoffOut(res.body), next: nextFor(res.body) },
      `Claimed ${line(res.body)}.`,
    );
  }

  if (sub === "working" || sub === "done" || sub === "failed") {
    const ho = handoffId(id, `handoff ${sub}`);
    const body: Record<string, unknown> = {};
    if (note) body.note = note;
    if (sub === "failed" && !note) {
      throw new AwikiError("invalid_argument", "Say why with --note.", {
        details: { field: "note", reason: "missing" },
      });
    }
    if (sub === "done") {
      const version = stringFlag(args, "version");
      if (version) body.version = version;
      if (boolFlag(args, "keep-open")) body.keep_open = true;
    }
    const res = await client.request<Handoff>("POST", `/handoffs/${ho}/${sub}`, { body });
    const h = res.body;
    const human =
      sub === "working"
        ? `Working on ${h.id}; the claim holds until ${new Date(h.claim?.until ?? 0).toISOString()}.`
        : sub === "done"
          ? `Done ${h.id}${h.result_version ? ` (v${h.result_version.number})` : ""}.`
          : `Gave up on ${h.id}; the thread stays open.`;
    return emit(ctx, { handoff: handoffOut(h) }, human);
  }

  throw new AwikiError(
    "invalid_argument",
    "Use `awiki handoff <cm_>`, or handoff ls|show|claim|working|done|failed.",
    { next: ["awiki handoff ls --json", "awiki help handoff"] },
  );
}
