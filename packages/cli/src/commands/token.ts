import { AwikiError, isId } from "@awiki/core";
import { type List, SCOPES, type Scope, type Token } from "../api-types.js";
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, clientFor, emit, type Output, serverFor } from "../context.js";
import { notSignedIn } from "../credentials.js";

export const TOKEN_FLAGS = {
  name: "string",
  scopes: "string",
  space: "string",
  "expires-at": "string",
  "expires-in": "string",
  limit: "string",
  cursor: "string",
} as const;

/** `read,write` or `read write` → validated scope list. */
export function parseScopes(raw: string): Scope[] {
  const scopes = raw.split(/[\s,]+/).filter(Boolean);
  if (scopes.length === 0) throw new AwikiError("invalid_argument", "--scopes is empty.");
  for (const scope of scopes) {
    if (!SCOPES.includes(scope as Scope)) {
      throw new AwikiError("invalid_argument", `Unknown scope "${scope}".`, {
        hint: `Scopes are: ${SCOPES.join(", ")}.`,
      });
    }
  }
  return [...new Set(scopes)] as Scope[];
}

/** `--expires-in 30d|12h|90m`, or `--expires-at` as an ISO date or epoch milliseconds. */
export function parseExpiry(args: ParsedArgs, now: number): number | null {
  const at = stringFlag(args, "expires-at");
  const inn = stringFlag(args, "expires-in");
  if (at && inn) {
    throw new AwikiError("invalid_argument", "Give --expires-at or --expires-in, not both.");
  }
  if (inn) {
    const m = /^(\d+)([dhm])$/.exec(inn);
    if (!m) {
      throw new AwikiError("invalid_argument", `Bad --expires-in "${inn}".`, {
        hint: "Use a number and a unit: 30d, 12h or 90m.",
      });
    }
    const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as "d" | "h" | "m"];
    return now + Number(m[1]) * unit;
  }
  if (at) {
    const ms = /^\d+$/.test(at) ? Number(at) : Date.parse(at);
    if (!Number.isFinite(ms) || ms <= now) {
      throw new AwikiError("invalid_argument", `--expires-at "${at}" is not a future time.`);
    }
    return ms;
  }
  return null;
}

/** `awiki token create|list|revoke` (§12.6). */
export async function token(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const [sub, ...rest] = args.positionals;
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const client = await clientFor(ctx, server);
  if (!client.hasToken) throw notSignedIn(server);

  if (sub === "create") {
    const name = stringFlag(args, "name") ?? rest[0];
    if (!name) {
      throw new AwikiError("invalid_argument", "A token needs a name.", {
        next: ["awiki token create --name ci"],
      });
    }
    const body: Record<string, unknown> = { name };
    const scopes = stringFlag(args, "scopes");
    if (scopes) body.scopes = parseScopes(scopes);
    const space = stringFlag(args, "space");
    if (space) body.space = space;
    const expires = parseExpiry(args, ctx.io.now());
    if (expires !== null) body.expires_at = expires;
    const res = await client.request<{ token: Token; secret: string }>("POST", "/tokens", {
      body,
      idempotent: true,
    });
    const { token: info, secret } = res.body;
    return emit(
      ctx,
      res.body,
      [
        `Created token ${info.name} (${info.id}) with scopes ${info.scopes.join(" ")}.`,
        "This is the only time the secret is shown; store it now:",
        secret,
      ].join("\n"),
    );
  }

  if (sub === "list" || sub === "ls") {
    const query: Record<string, string | undefined> = {
      limit: stringFlag(args, "limit"),
      cursor: stringFlag(args, "cursor"),
    };
    const res = await client.request<List<Token>>("GET", "/tokens", { query });
    const lines = res.body.items.map((t) => {
      const state = t.revoked_at
        ? "revoked"
        : t.expires_at && t.expires_at < ctx.io.now()
          ? "expired"
          : "active";
      return `${t.id}  ${state}  ${t.scopes.join(",")}  ${t.name}`;
    });
    if (lines.length === 0) lines.push("No tokens.");
    if (res.body.next_cursor) lines.push(`more: awiki token list --cursor ${res.body.next_cursor}`);
    return emit(ctx, res.body, lines.join("\n"));
  }

  if (sub === "revoke") {
    const id = rest[0];
    if (!id || !isId("token", id)) {
      throw new AwikiError("invalid_argument", "Give the id of the token to revoke (tk_…).", {
        next: ["awiki token list"],
      });
    }
    await client.request("DELETE", `/tokens/${encodeURIComponent(id)}`, { idempotent: true });
    return emit(ctx, { revoked: id }, `Revoked ${id}.`);
  }

  throw new AwikiError(
    "invalid_argument",
    sub ? `Unknown token command "${sub}".` : "Missing token command.",
    {
      hint: "Use `awiki token create`, `awiki token list` or `awiki token revoke <tk_…>`.",
      next: ["awiki token --help"],
    },
  );
}
