/** Handoff rows → `Handoff` JSON (api/openapi.yaml › handoffs), in their effective state. */
import { reservedUntil } from "@awiki/core";
import type { HandoffsTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { stateOf } from "../store/handoffs.js";
import { getUser } from "../store/users.js";
import { getVersion } from "../store/versions.js";
import { userRef } from "./serialize.js";

type Ref = ReturnType<typeof userRef>;

/** Rows → `Handoff` JSON, with users and versions looked up once. */
export async function handoffsJson(ctx: Ctx, rows: HandoffsTable[]) {
  const users = new Map<string, Ref>();
  for (const r of rows) {
    for (const id of [r.requested_by, r.target_user_id]) {
      if (users.has(id)) continue;
      const u = await getUser(ctx, id);
      users.set(id, u ? userRef(u) : { id, handle: "unknown", display_name: "Unknown user" });
    }
  }
  const versions = new Map<string, { id: string; number: number }>();
  for (const r of rows) {
    if (r.result_version_id && !versions.has(r.result_version_id)) {
      const v = await getVersion(ctx, r.result_version_id);
      if (v) versions.set(v.id, { id: v.id, number: v.number });
    }
  }
  const now = ctx.now();
  return (r: HandoffsTable) => {
    const state = stateOf(r, now);
    const held = (state === "claimed" || state === "working") && r.lease_until !== null;
    return {
      id: r.id,
      page: r.page_id,
      thread: r.thread_id,
      state,
      requested_by: users.get(r.requested_by),
      target: { user: users.get(r.target_user_id), session: r.target_session },
      reserved_until:
        state === "pending"
          ? reservedUntil({ targetSession: r.target_session, createdAt: r.created_at }, now)
          : null,
      claim: held ? { session: r.claimed_session, until: r.lease_until } : null,
      note: r.note,
      agent_note: r.agent_note,
      result_version: r.result_version_id ? (versions.get(r.result_version_id) ?? null) : null,
      created_at: r.created_at,
      updated_at: r.updated_at,
      expires_at: r.expires_at,
    };
  };
}

export async function handoffJson(ctx: Ctx, row: HandoffsTable) {
  return (await handoffsJson(ctx, [row]))(row);
}
