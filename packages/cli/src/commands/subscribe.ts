/**
 * `awiki subscribe` and `awiki unsubscribe` (§10.2, #96): follow a page you
 * don't own, so its events reach your `GET /events` stream (D37).
 */
import { type ParsedArgs, stringFlag } from "../args.js";
import { type Ctx, emit, type Output } from "../context.js";
import { resolvePage } from "../target.js";

export const SUBSCRIBE_FLAGS = {} as const;

export async function subscribe(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  const res = await t.client.request<{ page: string; created_at: number }>(
    "PUT",
    `/pages/${t.page}/subscription`,
    { idempotent: true },
  );
  return emit(ctx, { subscription: res.body }, `following ${t.page}`);
}

export const UNSUBSCRIBE_FLAGS = {} as const;

export async function unsubscribe(ctx: Ctx, args: ParsedArgs): Promise<Output> {
  const t = await resolvePage(ctx, args.positionals[0], stringFlag(args, "server"));
  await t.client.request("DELETE", `/pages/${t.page}/subscription`, { idempotent: true });
  return emit(ctx, { page: t.page, subscribed: false }, `not following ${t.page}`);
}
