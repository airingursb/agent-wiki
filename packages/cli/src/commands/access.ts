/**
 * `awiki access` (D38, #121): ask a page's managers for access, and, as a
 * manager, list and decide the requests (hard rule 1). A request answers the
 * same whether or not the page exists (§12.9), so the output never claims it
 * does. Requesters' messages are untrusted (hard rule 8).
 */
import { AwikiError, isAwikiError, isId, parseSelector, wrapUntrusted } from "@awiki/core";
import type { AccessRequest, AccessRequestState, List } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { accessRequestOut } from "../marked.js";
import { type PageTarget, resolvePage } from "../target.js";
import { scopeFlag } from "./share-link.js";

export const ACCESS_FLAGS = {
  scope: "string",
  message: "string",
  page: "string",
  state: "string",
  approve: "boolean",
  reject: "boolean",
  limit: "string",
  cursor: "string",
} as const;

const STATES: readonly AccessRequestState[] = ["pending", "approved", "rejected"];
const MAX_MESSAGE = 500;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** `awiki access request <page> | pending | decide <ar_…>`. */
export async function access(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, arg] = args.positionals;
  if (sub === "request") return request(ctx, args, arg);
  if (sub === "pending" || sub === "ls") return pending(ctx, args);
  if (sub === "decide") return decide(ctx, args, arg);
  throw new AwikiError(
    "invalid_argument",
    sub ? `Unknown access command "${sub}".` : "Use access request, pending or decide.",
    { next: ["awiki access --help"] },
  );
}

/**
 * The page to ask about. An id, a /p/ URL or a published file needs no
 * lookup; an awiki:// address does, and `/resolve` answers 404 for a page
 * the caller can't read, which is the usual reason to ask.
 */
async function requestTarget(
  ctx: Ctx,
  ref: string | undefined,
  server: string | undefined,
): Promise<PageTarget> {
  const address = ref !== undefined && parseSelector(ref).kind === "address";
  try {
    return await resolvePage(ctx, ref, server);
  } catch (err) {
    if (!address || !isAwikiError(err) || err.code !== "not_found") throw err;
    throw new AwikiError(
      "not_found",
      `${ref?.trim()} can't be looked up: it doesn't exist, or you can't read it yet.`,
      {
        hint: "An address only resolves for pages you can read. Ask for the page id (pg_…) or its /p/ URL, and request access with that.",
        next: ['awiki access request pg_… --message "<why you need it>"'],
        details: { field: "page", reason: "unresolvable" },
      },
    );
  }
}

async function request(ctx: Ctx, args: ParsedArgs, ref: string | undefined): Promise<Output> {
  const scope = scopeFlag(args) ?? "read";
  const message = stringFlag(args, "message");
  if (message !== undefined && message.length > MAX_MESSAGE) {
    throw new AwikiError("invalid_argument", `--message is at most ${MAX_MESSAGE} characters.`, {
      details: { field: "message", reason: "too_long" },
    });
  }
  const t = await requestTarget(ctx, ref, stringFlag(args, "server"));
  if (!t.client.hasToken) throw notSignedIn(t.server);
  const body: Record<string, unknown> = { scope };
  if (message) body.message = message;
  let res: { body: { state: "pending" } };
  try {
    res = await t.client.request<{ state: "pending" }>("POST", `/pages/${t.page}/access-requests`, {
      body,
      idempotent: true,
    });
  } catch (err) {
    // Only someone who can already read the page gets this; point them at it.
    const reason = isAwikiError(err) ? err.details?.reason : undefined;
    if (isAwikiError(err) && reason === "already_has_access" && err.next.length === 0) {
      err.next.push(`awiki open ${t.page}`);
    }
    throw err;
  }
  return emit(
    ctx,
    { ...res.body, page: t.page, scope, next: [`awiki open ${t.page}`] },
    [
      `Asked for ${scope} access to ${t.page}. If the page exists, its managers see the request;`,
      "the answer is the same either way, and you aren't told if it is turned down.",
      `Once a manager approves, you can open it: awiki open ${t.page}`,
    ].join("\n"),
  );
}

function line(r: AccessRequest): string {
  const decided =
    r.state === "approved"
      ? `  approved ${r.decided_scope ?? r.scope}${r.decided_by ? ` by @${r.decided_by.handle}` : ""}`
      : r.state === "rejected" && r.decided_by
        ? `  by @${r.decided_by.handle}`
        : "";
  const head = `${r.id}  ${r.state}  ${r.scope}  ${r.page.address} (${r.page.id})  from @${r.requester.handle}  ${day(r.created_at)}${decided}`;
  return r.message ? `${head}\n  message: ${r.message}` : head;
}

async function pending(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const state = stringFlag(args, "state");
  if (state !== undefined && !STATES.includes(state as AccessRequestState)) {
    throw new AwikiError("invalid_argument", `--state must be one of ${STATES.join(", ")}.`, {
      details: { field: "state", reason: "invalid" },
    });
  }
  const pageRef = stringFlag(args, "page");
  const target = pageRef ? await resolvePage(ctx, pageRef, stringFlag(args, "server")) : null;
  const client = target?.client ?? (await signedIn(ctx, args));
  const res = await client.request<List<AccessRequest>>("GET", "/access-requests", {
    query: {
      state,
      page: target?.page,
      limit: stringFlag(args, "limit"),
      cursor: stringFlag(args, "cursor"),
    },
  });
  const items = res.body.items;
  const tail = [
    items.some((r) => r.state === "pending")
      ? "decide: awiki access decide <ar_…> --approve [--scope read|edit] | --reject"
      : "",
    res.body.next_cursor ? `more: awiki access pending --cursor ${res.body.next_cursor}` : "",
  ].filter(Boolean);
  const human = items.length
    ? [wrapUntrusted(items.map(line).join("\n"), "access requests"), ...tail].join("\n")
    : `No ${state ?? "pending"} access requests.`;
  return emit(
    ctx,
    { items: items.map(accessRequestOut), next_cursor: res.body.next_cursor },
    human,
  );
}

async function signedIn(ctx: Ctx, args: ParsedArgs) {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  return client;
}

async function decide(ctx: Ctx, args: ParsedArgs, id: string | undefined): Promise<Output> {
  if (!id || !isId("access_request", id)) {
    throw new AwikiError("invalid_argument", "Give the access request id (ar_…).", {
      next: ["awiki access pending --json"],
      details: { field: "access_request", reason: id ? "invalid" : "missing" },
    });
  }
  const approve = boolFlag(args, "approve");
  const reject = boolFlag(args, "reject");
  if (approve === reject) {
    throw new AwikiError("invalid_argument", "Give exactly one of --approve or --reject.", {
      next: [`awiki access decide ${id} --approve`, `awiki access decide ${id} --reject`],
      details: { field: "approve", reason: approve ? "conflict" : "missing" },
    });
  }
  const scope = scopeFlag(args);
  if (scope && reject) {
    throw new AwikiError("invalid_argument", "--scope only goes with --approve.", {
      details: { field: "scope", reason: "invalid" },
    });
  }
  const client = await signedIn(ctx, args);
  const res = await client.request<AccessRequest>(
    "POST",
    `/access-requests/${id}/${approve ? "approve" : "reject"}`,
    { ...(approve ? { body: scope ? { scope } : {} } : {}), idempotent: true },
  );
  const r = res.body;
  const human = approve
    ? `Approved ${r.id}: @${r.requester.handle} can now ${r.decided_scope ?? r.scope} ${r.page.address}.`
    : `Rejected ${r.id}. @${r.requester.handle} isn't told, and may ask again.`;
  return emit(ctx, { access_request: accessRequestOut(r) }, human);
}
