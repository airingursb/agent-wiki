/**
 * Accounts (D30, D33): `awiki profile`, `awiki password`, `awiki sessions`
 * and `awiki invite`, the CLI side of the account center (hard rule 1).
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AwikiError, isId, untrustedField, wrapUntrusted } from "@awiki/core";
import type { List } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { ApiClient } from "../client.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";
import { personOut } from "../marked.js";
import { clientString } from "../provenance.js";

export const PROFILE_FLAGS = { name: "string", avatar: "string", "no-avatar": "boolean" } as const;
export const PASSWORD_FLAGS = {} as const;
export const SESSIONS_FLAGS = { all: "boolean" } as const;
export const INVITE_FLAGS = {
  role: "string",
  expires: "string",
  note: "string",
  handle: "string",
  name: "string",
  limit: "string",
  cursor: "string",
} as const;

interface MeUser {
  user: { id: string; handle: string; display_name: string; avatar_url?: string | null };
}

interface Session {
  id: string;
  user_agent: string | null;
  created_at: number;
  last_seen_at: number | null;
  expires_at: number;
  current: boolean;
}

interface Invite {
  id: string;
  role: string;
  note: string | null;
  state: "open" | "used" | "expired" | "revoked";
  expires_at: number;
  used_by: { handle: string } | null;
}

export async function signedIn(ctx: Ctx, args: ParsedArgs) {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  return { server, client };
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** A picture file for `--avatar` (D33, D35); the server checks the bytes again. */
export async function pictureFile(
  ctx: Ctx,
  file: string,
): Promise<{ data: Uint8Array; type: string }> {
  const path = resolve(ctx.io.cwd, file);
  const type = IMAGE_TYPES[path.slice(path.lastIndexOf(".")).toLowerCase()];
  if (!type) {
    throw new AwikiError("invalid_argument", "The picture must be a .png, .jpg or .webp file.");
  }
  return { data: new Uint8Array(await readFile(path)), type };
}

/**
 * A secret from the terminal (no echo), or the next line of stdin when it
 * isn't a terminal. `lines` is the stdin read once and shared by callers.
 */
async function secret(ctx: Ctx, label: string, lines: { rest: string[] | null }): Promise<string> {
  if (ctx.io.promptSecret) return ctx.io.promptSecret(label);
  lines.rest ??= (await ctx.io.readStdin()).split(/\r?\n/);
  const v = lines.rest.shift();
  if (!v) {
    throw new AwikiError("invalid_argument", `${label.replace(/:\s*$/, "")} is missing.`, {
      hint: "Run it in a terminal to be asked, or pipe the passwords in, one per line.",
    });
  }
  return v;
}

/** `awiki profile [set --name <n>] [--avatar <file> | --no-avatar]`. */
export async function profile(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub] = args.positionals;
  const { client } = await signedIn(ctx, args);
  if (sub === undefined || sub === "show") {
    const me = await client.request<MeUser>("GET", "/me");
    const u = me.body.user;
    return emit(
      ctx,
      me.body,
      `${u.display_name} (@${u.handle})${u.avatar_url ? "" : " · no picture"}`,
    );
  }
  if (sub !== "set") {
    throw new AwikiError("invalid_argument", `Unknown profile command "${sub}".`, {
      next: ["awiki profile --help"],
    });
  }
  const name = stringFlag(args, "name");
  const avatar = stringFlag(args, "avatar");
  const noAvatar = boolFlag(args, "no-avatar");
  if (avatar && noAvatar)
    throw new AwikiError("invalid_argument", "Give --avatar or --no-avatar, not both.");
  if (name === undefined && !avatar && !noAvatar) {
    throw new AwikiError("invalid_argument", "Nothing to change.", {
      hint: "Give --name, --avatar <file> or --no-avatar.",
      next: ['awiki profile set --name "Your Name"'],
    });
  }
  const done: string[] = [];
  if (name !== undefined) {
    await client.request("PATCH", "/me/profile", { body: { display_name: name } });
    done.push(`name set to ${name}`);
  }
  if (avatar) {
    await client.request("PUT", "/me/avatar", { raw: await pictureFile(ctx, avatar) });
    done.push("picture updated");
  }
  if (noAvatar) {
    await client.request("DELETE", "/me/avatar");
    done.push("picture removed");
  }
  const me = await client.request<MeUser>("GET", "/me");
  return emit(ctx, me.body, `Profile: ${done.join(", ")}.`);
}

/** `awiki password`: asks for the current and new password. */
export async function password(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const { client } = await signedIn(ctx, args);
  const lines = { rest: null as string[] | null };
  const current = await secret(ctx, "Current password: ", lines);
  const next = await secret(ctx, "New password (12+ characters): ", lines);
  if (next.length < 12) {
    throw new AwikiError("invalid_argument", "The new password must be at least 12 characters.");
  }
  await client.request("PUT", "/me/password", {
    body: { current_password: current, new_password: next },
  });
  return emit(
    ctx,
    { changed: true },
    "Password changed. Your other browsers were signed out; tokens keep working.",
  );
}

/** `awiki sessions ls | revoke <ses_…> | revoke --all`. */
export async function sessions(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, id] = args.positionals;
  const { client } = await signedIn(ctx, args);
  if (sub === undefined || sub === "ls" || sub === "list") {
    const res = await client.request<List<Session>>("GET", "/me/sessions", {
      query: { limit: 200 },
    });
    const lines = res.body.items.map(
      (s) =>
        `${s.id}  last active ${new Date(s.last_seen_at ?? s.created_at).toISOString()}  ${s.user_agent ?? "unknown browser"}`,
    );
    return emit(ctx, res.body, lines.length ? lines.join("\n") : "No signed-in browsers.");
  }
  if (sub === "revoke") {
    if (boolFlag(args, "all")) {
      const res = await client.request<{ ended: number }>("DELETE", "/me/sessions");
      return emit(ctx, res.body, `Signed out ${res.body.ended} browser(s).`);
    }
    if (!id || !isId("session", id)) {
      throw new AwikiError("invalid_argument", "Give a session id (ses_…) or --all.", {
        next: ["awiki sessions ls"],
      });
    }
    await client.request("DELETE", `/me/sessions/${encodeURIComponent(id)}`);
    return emit(ctx, { ended: id }, `Signed out ${id}.`);
  }
  throw new AwikiError("invalid_argument", `Unknown sessions command "${sub}".`, {
    next: ["awiki sessions --help"],
  });
}

/** `7d` → 7. Invites and share links last 1–30 days. */
export function parseDays(raw: string | undefined, flag = "expires"): number {
  if (raw === undefined) return 7;
  const m = /^(\d+)d?$/.exec(raw);
  const days = m ? Number(m[1]) : Number.NaN;
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new AwikiError("invalid_argument", `Bad --${flag} "${raw}".`, {
      hint: "Use days from 1d to 30d, e.g. 7d.",
      details: { field: flag, reason: "invalid" },
    });
  }
  return days;
}

/** The server and code from an invite link (`https://host/invite#<code>`). */
export function parseInviteUrl(raw: string): { server: string; code: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AwikiError("invalid_argument", "That isn't an invite link.", {
      hint: "Paste the whole link, like https://wiki.example.com/invite#…",
    });
  }
  const code = url.hash.slice(1);
  if (url.pathname !== "/invite" || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
    throw new AwikiError("invalid_argument", "That isn't an invite link.", {
      hint: "Paste the whole link, like https://wiki.example.com/invite#…",
    });
  }
  return { server: url.origin, code };
}

/** `awiki invite create|ls|revoke|accept`. */
export async function invite(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, arg] = args.positionals;

  if (sub === "accept") {
    if (!arg) {
      throw new AwikiError("invalid_argument", "Give the invite link.", {
        next: [
          'awiki invite accept "https://wiki.example.com/invite#…" --handle you --name "Your Name"',
        ],
      });
    }
    const { server, code } = parseInviteUrl(arg);
    const handle = stringFlag(args, "handle");
    const name = stringFlag(args, "name");
    if (!handle || !name) {
      throw new AwikiError("invalid_argument", "Give --handle and --name for the new account.", {
        next: [`awiki invite accept "${arg}" --handle you --name "Your Name"`],
      });
    }
    const pw = await secret(ctx, "Password (12+ characters): ", { rest: null });
    const client = new ApiClient({
      server,
      token: null,
      fetch: ctx.io.fetch,
      sleep: ctx.io.sleep,
      userAgent: clientString(),
    });
    const res = await client.request<MeUser>("POST", "/invites/accept", {
      body: { code, handle, display_name: name, password: pw },
    });
    return emit(
      ctx,
      { ...res.body, server, next: [`awiki login ${server}`] },
      `Created @${res.body.user.handle} on ${server}. Sign in with: awiki login ${server}`,
    );
  }

  const { client } = await signedIn(ctx, args);
  if (sub === "create") {
    const role = stringFlag(args, "role") ?? "member";
    const body: Record<string, unknown> = {
      role,
      expires_in_days: parseDays(stringFlag(args, "expires")),
    };
    const note = stringFlag(args, "note");
    if (note) body.note = note;
    const res = await client.request<{ invite: Invite; url: string }>("POST", "/invites", {
      body,
      idempotent: true,
    });
    return emit(
      ctx,
      res.body,
      [
        `Invite ${res.body.invite.id} (${role}, expires ${new Date(res.body.invite.expires_at).toISOString().slice(0, 10)}).`,
        "Send this link; it works once and isn't shown again:",
        res.body.url,
      ].join("\n"),
    );
  }
  if (sub === "ls" || sub === "list" || sub === undefined) {
    const res = await client.request<List<Invite>>("GET", "/invites", {
      query: { limit: stringFlag(args, "limit"), cursor: stringFlag(args, "cursor") },
    });
    const lines = res.body.items.map((i) =>
      `${i.id}  ${i.state}${i.used_by ? ` by @${i.used_by.handle}` : ""}  ${i.role}  ${i.note ?? ""}`.trimEnd(),
    );
    if (res.body.next_cursor) lines.push(`more: awiki invite ls --cursor ${res.body.next_cursor}`);
    const items = res.body.items.map((i) => ({
      ...i,
      note: i.note === null ? null : untrustedField(i.note, `${i.id} note`),
      used_by: i.used_by && personOut(i.used_by),
    }));
    return emit(
      ctx,
      { ...res.body, items },
      lines.length ? wrapUntrusted(lines.join("\n"), "invites") : "No invites.",
    );
  }
  if (sub === "revoke") {
    if (!arg || !isId("invite", arg)) {
      throw new AwikiError("invalid_argument", "Give the invite id (inv_…).", {
        next: ["awiki invite ls"],
      });
    }
    await client.request("DELETE", `/invites/${encodeURIComponent(arg)}`);
    return emit(ctx, { revoked: arg }, `Revoked ${arg}.`);
  }
  throw new AwikiError("invalid_argument", `Unknown invite command "${sub}".`, {
    next: ["awiki invite --help"],
  });
}
