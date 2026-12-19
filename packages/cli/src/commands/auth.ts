import { AwikiError } from "@awiki/core";
import type { CliLoginPoll, CliLoginStart, Me, Scope } from "../api-types.js";
import { boolFlag, type ParsedArgs, stringFlag } from "../args.js";
import { loadConfig, normalizeServer, saveConfig } from "../config.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import {
  assertTokenShape,
  getCredential,
  notSignedIn,
  removeCredential,
  saveCredential,
} from "../credentials.js";
import { clientString } from "../provenance.js";
import { parseScopes } from "./token.js";

export const LOGIN_FLAGS = { token: "string", scopes: "string", "no-browser": "boolean" } as const;

/**
 * `awiki login <url>`: browser approval (§12.6) by default; `--token` (or
 * `AWIKI_TOKEN`) for sandboxes without a browser. Either way the token is
 * checked against `/me` before it is saved.
 */
export async function login(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const raw = args.positionals[0] ?? stringFlag(args, "server") ?? ctx.io.env.AWIKI_URL;
  if (!raw) {
    throw new AwikiError("invalid_argument", "Which server? Give its URL.", {
      next: ["awiki login http://localhost:7420"],
    });
  }
  const server = normalizeServer(raw);
  const given = stringFlag(args, "token");
  const token = given ?? (await browserLogin(ctx, server, args));
  assertTokenShape(token);

  const me = await whoAmI(ctx, server, token);
  if (me.kind !== "user") {
    throw new AwikiError("unauthenticated", `${server} did not accept that token.`, {
      hint: "It may be revoked or expired. Create a new one with `awiki token create`.",
    });
  }
  await saveCredential(ctx.paths, server, {
    token,
    token_id: me.token?.id ?? null,
    handle: me.user.handle,
    saved_at: ctx.io.now(),
  });
  const config = await loadConfig(ctx.paths);
  config.servers[server] = {};
  config.default_server = server;
  await saveConfig(ctx.paths, config);

  return emit(
    ctx,
    { server, user: me.user, role: me.role, scopes: me.scopes, token: me.token ?? null },
    `Signed in to ${server} as ${me.user.handle} (${me.scopes.join(" ")}).`,
  );
}

async function browserLogin(ctx: Ctx, server: string, args: ParsedArgs): Promise<string> {
  const client = await clientFor(ctx, server, null);
  const scopes: Scope[] | undefined = stringFlag(args, "scopes")
    ? parseScopes(stringFlag(args, "scopes") as string)
    : undefined;
  const start = await client.request<CliLoginStart>("POST", "/auth/cli/start", {
    body: scopes ? { client: clientString(), scopes } : { client: clientString() },
  });
  const { code, verify_url, poll_token, interval_ms, expires_at } = start.body;
  ctx.io.log(`Open ${verify_url} and check that it shows the code ${code}.`);
  ctx.io.log("Waiting for you to approve the login in the browser…");
  if (!boolFlag(args, "no-browser") && ctx.io.stdoutIsTTY) ctx.io.openUrl(verify_url);

  const interval = Math.max(interval_ms, 1000);
  while (ctx.io.now() < expires_at) {
    await ctx.io.sleep(interval);
    const poll = await client.request<CliLoginPoll>("POST", "/auth/cli/poll", {
      body: { poll_token },
    });
    const result = poll.body;
    if (result.state === "approved") return result.token;
    if (result.state === "denied") {
      throw new AwikiError("forbidden", "The login was denied in the browser.", {
        next: [`awiki login ${server}`],
      });
    }
    if (result.state === "expired") break;
  }
  throw new AwikiError("unauthenticated", "The login expired before it was approved.", {
    hint: "Start again; or create a token in the browser and pass it with --token.",
    next: [`awiki login ${server}`, `awiki login ${server} --token <token>`],
  });
}

async function whoAmI(ctx: Ctx, server: string, token: string): Promise<Me> {
  const client = await clientFor(ctx, server, token);
  return (await client.request<Me>("GET", "/me")).body;
}

export const WHOAMI_FLAGS = {} as const;

export async function whoami(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);
  const me = (await client.request<Me>("GET", "/me")).body;
  if (me.kind !== "user") throw notSignedIn(server);
  const lines = [
    `${me.user.handle} on ${server}`,
    `role: ${me.role}`,
    `scopes: ${me.scopes.join(" ")}`,
    `personal space: ${me.personal_space.name}`,
  ];
  if (me.token) lines.push(`token: ${me.token.name} (${me.token.id})`);
  return emit(
    ctx,
    {
      server,
      user: me.user,
      role: me.role,
      via: me.via,
      scopes: me.scopes,
      personal_space: me.personal_space,
      token: me.token ?? null,
    },
    lines.join("\n"),
  );
}

export const LOGOUT_FLAGS = { revoke: "boolean" } as const;

/** Forgets the stored token; `--revoke` also revokes it on the server first. */
export async function logout(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const { server } = await serverFor(ctx, stringFlag(args, "server") ?? args.positionals[0]);
  const stored = await getCredential(ctx.paths, server);
  let revoked = false;
  if (boolFlag(args, "revoke") && stored) {
    const client = await clientFor(ctx, server, stored.token);
    const id = stored.token_id ?? (await tokenIdFromMe(client));
    if (id) {
      await client.request("DELETE", `/tokens/${encodeURIComponent(id)}`, { idempotent: true });
      revoked = true;
    }
  }
  const removed = await removeCredential(ctx.paths, server);
  const human = removed
    ? `Signed out of ${server}${revoked ? " and revoked the token" : ""}.`
    : `Not signed in to ${server}; nothing to do.`;
  const note = ctx.io.env.AWIKI_TOKEN ? "\nAWIKI_TOKEN is still set in your environment." : "";
  return emit(ctx, { server, signed_out: removed, revoked }, `${human}${note}`);
}

async function tokenIdFromMe(
  client: Awaited<ReturnType<typeof clientFor>>,
): Promise<string | null> {
  const me = (await client.request<Me>("GET", "/me")).body;
  return me.kind === "user" ? (me.token?.id ?? null) : null;
}
