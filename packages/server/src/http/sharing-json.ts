/** Share link and access request rows → `ShareLink`, `AccessRequest`, `PageLocator` (D38). */
import type { AccessRequestsTable, PagesTable, ShareLinksTable } from "../db/schema.js";
import type { Ctx } from "../store/context.js";
import { shareLinkState } from "../store/share-links.js";
import { getSpace } from "../store/spaces.js";
import { getUser } from "../store/users.js";
import { userRef } from "./serialize.js";

type Ref = ReturnType<typeof userRef>;

/** Looks each user up once per response. */
function userRefs(ctx: Ctx) {
  const cache = new Map<string, Promise<Ref>>();
  return (id: string): Promise<Ref> => {
    let p = cache.get(id);
    if (!p) {
      p = getUser(ctx, id).then((u) =>
        u ? userRef(u) : { id, handle: "unknown", display_name: "Unknown user" },
      );
      cache.set(id, p);
    }
    return p;
  };
}

/** `PageLocator`: the id and the `awiki://space/slug` address. */
export async function pageLocator(ctx: Ctx, page: Pick<PagesTable, "id" | "space_id" | "slug">) {
  const space = await getSpace(ctx, page.space_id);
  return { id: page.id, address: `awiki://${space?.name ?? "unknown"}/${page.slug}` };
}

/** `ShareLink`. The secret and its hash never leave the server. */
export async function shareLinksJson(ctx: Ctx, rows: ShareLinksTable[]) {
  const ref = userRefs(ctx);
  const now = ctx.now();
  return Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      page_id: r.page_id,
      scope: r.scope,
      max_uses: r.max_uses,
      uses: r.uses,
      note: r.note,
      created_by: await ref(r.created_by),
      created_at: r.created_at,
      expires_at: r.expires_at,
      last_used_at: r.last_used_at,
      revoked_at: r.revoked_at,
      state: shareLinkState(r, now),
    })),
  );
}

/** `AccessRequest`. `message` is the requester's own text (untrusted, hard rule 8). */
export async function accessRequestsJson(ctx: Ctx, rows: AccessRequestsTable[]) {
  const ref = userRefs(ctx);
  const pages = new Map<string, Promise<{ id: string; address: string }>>();
  const locator = (id: string) => {
    let p = pages.get(id);
    if (!p) {
      p = ctx.q
        .selectFrom("pages")
        .select(["id", "space_id", "slug"])
        .where("id", "=", id)
        .executeTakeFirst()
        .then((page) => (page ? pageLocator(ctx, page) : { id, address: "" }));
      pages.set(id, p);
    }
    return p;
  };
  return Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      page: await locator(r.page_id),
      requester: await ref(r.requester_id),
      scope: r.scope,
      message: r.message,
      state: r.state,
      decided_scope: r.decided_scope,
      decided_by: r.decided_by ? await ref(r.decided_by) : null,
      decided_at: r.decided_at,
      created_at: r.created_at,
    })),
  );
}
