/** `awiki notifications` and `awiki notifications read` (§15.4, D40). */
import { AwikiError, untrustedField, wrapUntrusted } from "@awiki/core";
import type { VersionRef } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { type Person, personOut } from "../marked.js";

export const NOTIFICATIONS_FLAGS = {
  unread: "boolean",
  limit: "string",
  cursor: "string",
  "up-to": "string",
} as const;

interface Notification {
  id: string;
  kind: string;
  created_at: number;
  unread: boolean;
  page: { id: string; title: string; address: string; url: string };
  actor: Person;
  thread: string | null;
  comment: string | null;
  excerpt: string | null;
  handoff: { id: string; state: string } | null;
  version: VersionRef | null;
  scope: "read" | "edit" | null;
}

function whole(raw: string | undefined, name: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new AwikiError("invalid_argument", `--${name} must be a whole number from 1 to ${max}.`, {
      details: { field: name, reason: "invalid" },
    });
  }
  return n;
}

const out = (n: Notification) => ({
  ...n,
  page: { ...n.page, title: untrustedField(n.page.title, `${n.page.address} title`) },
  actor: personOut(n.actor),
  excerpt: n.excerpt === null ? null : untrustedField(n.excerpt, `${n.kind} by @${n.actor.handle}`),
});

const WHAT: Record<string, (n: Notification) => string> = {
  mention: () => "mentioned you on",
  reply: () => "replied on",
  comment: () => "commented on",
  resolved: () => "resolved your thread on",
  handoff: () => "handed your agent a thread on",
  handoff_result: (n) =>
    `${n.handoff?.state === "failed" ? "couldn't finish" : "finished"} your handoff on`,
  published: (n) => `published v${n.version?.number} of`,
  shared: (n) => `gave you ${n.scope} access to`,
  access_request: (n) => `asks for ${n.scope} access to`,
};

export async function notifications(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [action, extra] = args.positionals;
  if ((action !== undefined && action !== "read") || extra !== undefined) {
    throw new AwikiError("invalid_argument", `Unknown: awiki notifications ${action}.`, {
      next: ["awiki notifications --unread", "awiki notifications read"],
    });
  }
  const upTo = whole(stringFlag(args, "up-to"), "up-to", Number.MAX_SAFE_INTEGER);
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);

  if (action === "read") {
    const res = await client.request<{ unread: number }>("POST", "/notifications/read", {
      body: { up_to: upTo ?? ctx.io.now() },
    });
    const left = res.body.unread;
    return emit(ctx, res.body, left ? `${left} still unread.` : "All read.");
  }
  if (upTo !== undefined) {
    throw new AwikiError("invalid_argument", "--up-to goes with `awiki notifications read`.");
  }

  const unread = boolFlag(args, "unread");
  const { items, next_cursor, ...rest } = (
    await client.request<{ items: Notification[]; next_cursor: string | null; unread: number }>(
      "GET",
      "/notifications",
      {
        query: {
          ...(unread ? { unread: "true" } : {}),
          limit: whole(stringFlag(args, "limit"), "limit", 200) ?? 20,
          cursor: stringFlag(args, "cursor"),
        },
      },
    )
  ).body;
  const lines = items.flatMap((n) => [
    `${n.unread ? "●" : " "} ${new Date(n.created_at).toISOString().slice(0, 16).replace("T", " ")}  @${n.actor.handle} ${(WHAT[n.kind] ?? (() => n.kind))(n)} ${n.page.title}`,
    ...(n.excerpt ? [`    ${n.excerpt}`] : []),
    `    ${[n.handoff?.id, n.comment ?? n.thread, n.page.address].filter(Boolean).join("  ")}`,
  ]);
  const human =
    (lines.length
      ? wrapUntrusted(lines.join("\n"), "notifications")
      : unread
        ? "Nothing new."
        : "No notifications.") +
    (next_cursor
      ? `\nMore: awiki notifications${unread ? " --unread" : ""} --cursor ${next_cursor}`
      : "");
  return emit(ctx, { items: items.map(out), next_cursor, unread: rest.unread }, human);
}
