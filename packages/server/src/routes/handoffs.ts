/**
 * Handoffs (§11.5, §11.6, D21, api/openapi.yaml › handoffs). Who may create
 * and claim is `handoffDenial` / `handoffClaimDenial` in core; the state
 * machine and timing are `core/handoffs.ts`. States are computed when read
 * (D36), and claims are conditional updates (`store/handoffs.ts`), so two
 * watchers never get the same handoff.
 */
import {
  type Actor,
  API_PREFIX,
  AwikiError,
  canTransition,
  HANDOFF_STATES,
  handoffClaimDenial,
  handoffDenial,
  isClaimant,
  isId,
  mayClaimFrom,
  reservedUntil,
} from "@awiki/core";
import type { Context, Hono } from "hono";
import type { HandoffsTable } from "../db/schema.js";
import { latestSeq, type OutboxTail } from "../events/tail.js";
import { requireScope, requireUser } from "../http/auth.js";
import { encodeCursor, jsonBody, pageQuery } from "../http/body.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import {
  handoffNotFound,
  invalid,
  MAX_NOTE,
  MAX_SESSION,
  MAX_WATCH_S,
  onlyKeys,
  stateConflict,
  text,
} from "../http/handoff-args.js";
import { handoffJson, handoffsJson } from "../http/handoff-json.js";
import { idempotentWrite } from "../http/idempotent.js";
import {
  denialError,
  type LoadedPage,
  loadPage,
  parseVersionSelector,
  resolveVersion,
} from "../http/pages.js";
import { commentEvent, handoffEvent, threadEvent } from "../store/comment-events.js";
import { createComment, getComment, setThreadState } from "../store/comments.js";
import { type Ctx, json } from "../store/context.js";
import {
  advanceHandoff,
  claimCandidates,
  claimHandoff,
  createHandoff,
  getHandoff,
  listHandoffs,
  type StateFilter,
  stateOf,
} from "../store/handoffs.js";
import { loadPageAccess } from "../store/pages.js";
import { readCtx, transaction } from "../store/tx.js";
import { getUser } from "../store/users.js";
import { getVersion } from "../store/versions.js";

/** How often a waiting watch looks again without new events (reservations and leases end silently). */
const WATCH_STEP_MS = 2_000;

export function handoffRoutes(app: Hono<AppEnv>, deps: AppDeps, tail: OutboxTail): void {
  const P = API_PREFIX;
  const read = () => readCtx(deps.db, deps.clock);

  /** The handoff and its page, readable by the actor; else 404 (410 for a deleted page's managers). */
  async function loadHandoff(ctx: Ctx, actor: Actor, id: string) {
    const row = isId("handoff", id) ? await getHandoff(ctx, id) : undefined;
    if (!row) throw handoffNotFound(id);
    const loaded = await loadPage(ctx, actor, row.page_id, "read").catch((err: unknown) => {
      throw err instanceof AwikiError && err.code === "not_found" ? handoffNotFound(id) : err;
    });
    return { row, loaded };
  }

  async function assertTarget(ctx: Ctx, actor: Actor, loaded: LoadedPage, row: HandoffsTable) {
    const denial = handoffClaimDenial(actor, loaded.access, row.target_user_id);
    if (!denial) return;
    if (denial.code === "forbidden" && denial.reason === "not_target") {
      const target = await getUser(ctx, row.target_user_id);
      throw new AwikiError(
        "forbidden",
        `${row.id} is for ${target ? `@${target.handle}` : "someone else"}'s agents.`,
        {
          hint: "Only the author of the page's live version can claim it.",
          details: { need: "handoff", reason: "not_target" },
        },
      );
    }
    throw denialError(denial, loaded.page);
  }

  // Create. ---------------------------------------------------------------------

  app.post(`${P}/comments/:comment_id/handoffs`, async (c) => {
    const auth = requireUser(c);
    const raw = await c.req.text();
    let b: Record<string, unknown> = {};
    if (raw.trim() !== "") {
      try {
        b = JSON.parse(raw);
      } catch {
        throw invalid("body", "The body is not valid JSON.");
      }
      if (typeof b !== "object" || b === null || Array.isArray(b)) {
        throw invalid("body", "The body must be a JSON object.");
      }
    }
    onlyKeys(b, ["note"]);
    const note = text(b, "note", MAX_NOTE);
    const commentId = c.req.param("comment_id");
    const ctx = read();
    const comment = isId("comment", commentId) ? await getComment(ctx, commentId) : undefined;
    const noComment = new AwikiError("not_found", `No comment ${commentId} that you can see.`, {
      hint: "List a page's comments with `awiki comments <page>`.",
    });
    if (!comment) throw noComment;
    const loaded = await loadPage(ctx, auth.actor, comment.page_id, "read").catch(
      (err: unknown) => {
        throw err instanceof AwikiError && err.code === "not_found" ? noComment : err;
      },
    );
    const denial = handoffDenial(auth.actor, loaded.access);
    if (denial) throw denialError(denial, loaded.page);
    const root = comment.parent_id === null ? comment : await getComment(ctx, comment.thread_id);
    if (!root) throw noComment;
    if (root.state === "resolved") {
      throw new AwikiError("conflict", `Thread ${root.id} is resolved.`, {
        hint: "Reopen it first if there is more to do.",
        next: [`awiki comment --reopen ${root.id}`],
        details: { reason: "thread_resolved" },
      });
    }
    const live = loaded.page.live_version_id
      ? await getVersion(ctx, loaded.page.live_version_id)
      : undefined;
    if (!live) throw new AwikiError("not_found", `${loaded.page.id} has no live version.`);
    const prov = json.parse<{ agent?: { session?: unknown } }>(live.provenance);
    const session = typeof prov.agent?.session === "string" ? prov.agent.session : null;
    return idempotentWrite(
      c,
      deps,
      { actorId: auth.user.id, route: `POST /comments/${commentId}/handoffs`, rawBody: raw },
      async (tx) => {
        const r = await createHandoff(tx, {
          pageId: loaded.page.id,
          threadId: root.id,
          requestedBy: auth.user.id,
          targetUserId: live.author_id,
          targetSession: session ? session.slice(0, MAX_SESSION) : null,
          note,
        });
        if ("open" in r) {
          const state = stateOf(r.open, tx.now());
          throw new AwikiError(
            "conflict",
            `Thread ${root.id} already has ${r.open.id} (${state}).`,
            {
              hint: "One unfinished handoff per thread; wait for it to finish, fail or expire.",
              next: [`awiki handoff ls --page ${loaded.page.id} --role requested --json`],
              details: { reason: "handoff_open", handoff: { id: r.open.id, state } },
            },
          );
        }
        await handoffEvent(tx, "handoff.created", auth.user.id, r.ok, "pending");
        return { status: 201, body: await handoffJson(tx, r.ok) };
      },
    );
  });

  // Read. -----------------------------------------------------------------------

  app.get(`${P}/handoffs`, async (c) => {
    const auth = requireScope(c, "read");
    const role = c.req.query("role") ?? "target";
    if (role !== "target" && role !== "requested") {
      throw invalid("role", "`role` must be target or requested.");
    }
    const state = (c.req.query("state") ?? "open") as StateFilter;
    if (state !== "open" && state !== "all" && !HANDOFF_STATES.includes(state)) {
      throw invalid("state", `\`state\` must be open, all or one of ${HANDOFF_STATES.join(", ")}.`);
    }
    const pageId = c.req.query("page");
    if (pageId !== undefined && !isId("page", pageId)) {
      throw invalid("page", "`page` must be a page id (pg_…).", "pattern");
    }
    const { limit, cursor } = pageQuery<{ c: number; i: string }>(c);
    const ctx = read();
    const rows = await listHandoffs(ctx, auth.actor, {
      userId: auth.user.id,
      role,
      state,
      limit,
      ...(pageId ? { pageId } : {}),
      ...(cursor ? { before: { createdAt: cursor.c, id: cursor.i } } : {}),
    });
    const shown = rows.slice(0, limit);
    const toJson = await handoffsJson(ctx, shown);
    const last = shown[shown.length - 1];
    return c.json({
      items: shown.map(toJson),
      next_cursor:
        rows.length > limit && last ? encodeCursor({ c: last.created_at, i: last.id }) : null,
    });
  });

  app.get(`${P}/handoffs/:handoff_id`, async (c) => {
    const ctx = read();
    const { row } = await loadHandoff(ctx, c.get("auth").actor, c.req.param("handoff_id"));
    return c.json(await handoffJson(ctx, row));
  });

  // Claim. ----------------------------------------------------------------------

  function sessionOf(b: Record<string, unknown>) {
    return text(b, "session", MAX_SESSION);
  }

  /** Claims the oldest handoff this caller may have, or null. */
  async function claimNext(
    auth: ReturnType<typeof requireUser>,
    o: { session: string | null; pageId?: string },
  ) {
    const candidates = await claimCandidates(read(), {
      userId: auth.user.id,
      session: o.session,
      limit: 20,
      ...(o.pageId ? { pageId: o.pageId } : {}),
    });
    for (const cand of candidates) {
      const loaded = await loadPageAccess(read(), auth.actor, cand.page_id);
      if (!loaded || handoffClaimDenial(auth.actor, loaded.access, cand.target_user_id)) continue;
      const out = await transaction(
        deps.db,
        async (tx) => {
          const row = await claimHandoff(tx, cand.id, {
            tokenId: auth.token?.id ?? null,
            session: o.session,
          });
          if (!row) return null;
          await handoffEvent(tx, "handoff.updated", auth.user.id, row, "claimed");
          return handoffJson(tx, row);
        },
        deps.clock,
      );
      if (out) return out;
    }
    return null;
  }

  app.post(`${P}/handoffs/watch`, async (c) => {
    const auth = requireScope(c, "comment");
    const b = await jsonBody(c, { optional: true });
    onlyKeys(b, ["timeout", "page", "session"]);
    const timeout = b.timeout ?? MAX_WATCH_S;
    if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 0) {
      throw invalid("timeout", `\`timeout\` must be 0–${MAX_WATCH_S} seconds.`);
    }
    if (timeout > MAX_WATCH_S) throw invalid("timeout", `\`timeout\` is at most ${MAX_WATCH_S}.`);
    const pageId = b.page;
    if (pageId !== undefined && (typeof pageId !== "string" || !isId("page", pageId))) {
      throw invalid("page", "`page` must be a page id (pg_…).", "pattern");
    }
    const session = sessionOf(b);
    const signal = c.req.raw.signal;
    const deadline = Date.now() + timeout * 1000;
    for (;;) {
      const seq = await latestSeq(deps.db);
      const got = await claimNext(auth, { session, ...(pageId ? { pageId } : {}) });
      if (got) return c.json(got);
      const left = deadline - Date.now();
      if (left <= 0 || signal.aborted) return c.body(null, 204);
      await tail.wait(seq, Math.min(left, WATCH_STEP_MS), signal);
    }
  });

  app.post(`${P}/handoffs/:handoff_id/claim`, async (c) => {
    const auth = requireUser(c);
    const b = await jsonBody(c, { optional: true });
    onlyKeys(b, ["session"]);
    const session = sessionOf(b);
    const out = await transaction(
      deps.db,
      async (tx) => {
        const { row, loaded } = await loadHandoff(tx, auth.actor, c.req.param("handoff_id"));
        await assertTarget(tx, auth.actor, loaded, row);
        const now = tx.now();
        const state = stateOf(row, now);
        if (!canTransition(state, "claim")) throw stateConflict(row, state, "claim");
        const h = { targetSession: row.target_session, createdAt: row.created_at };
        if (!mayClaimFrom(h, session, now)) {
          const until = reservedUntil(h, now);
          throw new AwikiError("conflict", `${row.id} goes to the session that published first.`, {
            hint: "That agent session gets two minutes to pick it up; any of your agents may after that.",
            next: ["awiki watch --json"],
            details: { reason: "handoff_reserved", handoff: { id: row.id, state }, until },
          });
        }
        const next = await claimHandoff(tx, row.id, {
          tokenId: auth.token?.id ?? null,
          session,
        });
        if (!next) {
          const now2 = (await getHandoff(tx, row.id)) ?? row;
          throw stateConflict(row, stateOf(now2, tx.now()), "claim");
        }
        await handoffEvent(tx, "handoff.updated", auth.user.id, next, "claimed");
        return handoffJson(tx, next);
      },
      deps.clock,
    );
    return c.json(out);
  });

  // Progress. -------------------------------------------------------------------

  async function advance(c: Context<AppEnv>, action: "working" | "done" | "failed") {
    const auth = requireUser(c);
    const b = await jsonBody(c, { optional: action !== "failed" });
    onlyKeys(b, action === "done" ? ["version", "note", "keep_open"] : ["note"]);
    const note = text(b, "note", MAX_NOTE, action === "failed");
    let versionRef: ReturnType<typeof parseVersionSelector> | undefined;
    if (b.version !== undefined && b.version !== null) {
      if (typeof b.version !== "string")
        throw invalid("version", "`version` must be 3, v3 or v_….");
      versionRef = parseVersionSelector(b.version);
    }
    if (b.keep_open !== undefined && typeof b.keep_open !== "boolean") {
      throw invalid("keep_open", "`keep_open` must be true or false.");
    }
    const keepOpen = b.keep_open === true;
    const out = await transaction(
      deps.db,
      async (tx) => {
        const { row, loaded } = await loadHandoff(tx, auth.actor, c.req.param("handoff_id") ?? "");
        await assertTarget(tx, auth.actor, loaded, row);
        const state = stateOf(row, tx.now());
        if (!canTransition(state, action)) throw stateConflict(row, state, action);
        if (!isClaimant(row.claimed_by_token, auth.token?.id ?? null)) {
          throw new AwikiError("conflict", `${row.id} is held by another of your agents.`, {
            hint: "Only the token that claimed it can report on it.",
            details: { reason: "handoff_claimed_elsewhere", handoff: { id: row.id, state } },
          });
        }
        const version = versionRef ? await resolveVersion(tx, loaded.page, versionRef) : undefined;
        const next = await advanceHandoff(tx, row, {
          state: action,
          ...(note !== null ? { agentNote: note } : {}),
          ...(version ? { resultVersionId: version.id } : {}),
        });
        if (!next) {
          const fresh = (await getHandoff(tx, row.id)) ?? row;
          throw stateConflict(row, stateOf(fresh, tx.now()), action);
        }
        if (action === "done") {
          const root = await getComment(tx, row.thread_id);
          if (root) {
            const head = version ? `Fixed in v${version.number}.` : "Done.";
            const reply = await createComment(tx, {
              pageId: row.page_id,
              authorId: auth.user.id,
              tokenId: auth.token?.id ?? null,
              body: note ? `${head}\n\n${note}` : head,
              parent: root,
            });
            await commentEvent(tx, "comment.created", auth.user.id, reply);
            if (!keepOpen && root.state !== "resolved") {
              await setThreadState(tx, root, {
                state: "resolved",
                by: auth.user.id,
                note: version ? `Fixed in v${version.number}` : note,
              });
              await threadEvent(tx, "thread.resolved", auth.user.id, root);
            }
          }
        }
        await handoffEvent(tx, "handoff.updated", auth.user.id, next, action);
        return handoffJson(tx, next);
      },
      deps.clock,
    );
    return c.json(out);
  }

  app.post(`${P}/handoffs/:handoff_id/working`, (c) => advance(c, "working"));
  app.post(`${P}/handoffs/:handoff_id/done`, (c) => advance(c, "done"));
  app.post(`${P}/handoffs/:handoff_id/failed`, (c) => advance(c, "failed"));
}
