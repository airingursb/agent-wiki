/**
 * Asking for access to a page (§12.10, D38), for the API route and the form on
 * the reader's not-found page. The caller answers the same whatever happened
 * here: only someone who can already read the page and has the asked access
 * learns anything (`already_has_access`).
 */
import {
  type Actor,
  accessLevel,
  canRead,
  coversScope,
  type GrantScope,
  isId,
  redeemDenial,
} from "@awiki/core";
import { createAccessRequest } from "../store/access-requests.js";
import type { Ctx } from "../store/context.js";
import { appendEvent } from "../store/events.js";
import { loadPageAccess } from "../store/pages.js";
import { alreadyHasAccess } from "./sharing-args.js";

/** `actor` must pass `canRequestAccess`; the caller has counted the attempt against the limit. */
export async function askForAccess(
  tx: Ctx,
  actor: Actor & { kind: "user" },
  o: { pageId: string; scope: GrantScope; message: string | null },
): Promise<void> {
  const loaded = isId("page", o.pageId) ? await loadPageAccess(tx, actor, o.pageId) : null;
  // Something to ask about: the page exists, isn't deleted and is in the token's
  // space. `redeemDenial` says exactly that for an actor `canRequestAccess` allows.
  if (!loaded || redeemDenial(actor, loaded.access) !== null) return;
  const level = accessLevel(actor, loaded.access);
  if (coversScope(level, o.scope)) {
    // Only someone who can read the page learns anything from this answer.
    if (level !== null && canRead(actor, loaded.access)) throw alreadyHasAccess(o.pageId, level);
    return;
  }
  const row = await createAccessRequest(tx, {
    pageId: o.pageId,
    requesterId: actor.userId,
    scope: o.scope,
    message: o.message,
  });
  if (!row) return; // one is already pending; it is kept
  await appendEvent(tx, {
    type: "access.requested",
    pageId: o.pageId,
    actorId: actor.userId,
    payload: {
      page: o.pageId,
      request: row.id,
      requester: actor.userId,
      scope: o.scope,
      state: "pending",
    },
  });
}
