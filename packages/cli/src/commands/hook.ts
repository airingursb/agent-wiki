/**
 * `awiki hook session-start` (§17.4): what the hook from `awiki setup hooks`
 * runs when an agent session starts. Its output goes into the agent's context,
 * so it is one line of our own words with a count: never a title, a name or a
 * note. It must not get in the way either: not signed in, no server, or an
 * answer that takes too long is silence and exit 0.
 */
import { AwikiError } from "@awiki/core";
import type { ParsedArgs } from "../args.js";
import { stringFlag } from "../args.js";
import { type Ctx, type Output, serverFor } from "../context.js";
import { tokenFor } from "../credentials.js";
import { clientString } from "../provenance.js";

export const HOOK_FLAGS = {} as const;

const TIMEOUT_MS = 2_500;
const MAX = 50;

async function waiting(ctx: Ctx, args: ParsedArgs): Promise<number> {
  const { server } = await serverFor(ctx, stringFlag(args, "server"));
  const token = await tokenFor(ctx.paths, server, ctx.io.env);
  if (!token) return 0;
  // Not through ApiClient: a retry would hold up the session.
  const res = await ctx.io.fetch(
    `${server}/api/v1/handoffs?role=target&state=pending&limit=${MAX}`,
    {
      headers: { authorization: `Bearer ${token}`, "user-agent": clientString() },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!res.ok) return 0;
  const { items } = (await res.json()) as { items?: unknown };
  return Array.isArray(items) ? items.length : 0;
}

export async function hook(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  if (args.positionals[0] !== "session-start" || args.positionals.length > 1) {
    throw new AwikiError("invalid_argument", "awiki hook knows: session-start.", {
      hint: "Agents run this from the hook that `awiki setup hooks` adds.",
      next: ["awiki setup hooks --dry-run"],
    });
  }
  const n = await waiting(ctx, args).catch(() => 0);
  if (ctx.json) return { stdout: `${JSON.stringify({ handoffs: n })}\n` };
  if (n === 0) return { stdout: "" };
  const what = n === 1 ? "1 comment thread was" : `${n === MAX ? `${n}+` : n} comment threads were`;
  return {
    stdout: `awiki: ${what} handed to this user's agent. Tell the user; if they want you to handle ${n === 1 ? "it" : "them"}, run \`awiki watch --once --json\`.\n`,
  };
}
