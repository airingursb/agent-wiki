import type { Actor } from "@awiki/core";
import {
  appendVersion,
  type Ctx,
  createTeamSpace,
  createUser,
  type Db,
  insertPage,
  type NewPage,
  recordBlob,
  transaction,
} from "../../src/index.js";
import type { TestClock } from "./harness.js";
import { uniq } from "./harness.js";

export function sessionActor(
  userId: string,
  role: "admin" | "member" | "visitor" = "member",
): Actor {
  return { kind: "user", userId, role, token: null, unlocked: [] };
}

export const anonymous: Actor = { kind: "anonymous", unlocked: [] };

export async function makeUser(db: Db, clock: TestClock, handle = uniq("u")) {
  return transaction(db, (ctx) => createUser(ctx, { handle, displayName: handle }), clock);
}

export async function makeTeam(db: Db, clock: TestClock, ownerId: string) {
  const name = uniq("team");
  return transaction(db, (ctx) => createTeamSpace(ctx, { name, title: name, ownerId }), clock);
}

const SHA = "a".repeat(64);

/** A page with one live version, as the publish flow would leave it. */
export async function makePage(
  db: Db,
  clock: TestClock,
  input: Partial<NewPage> & { spaceId: string; ownerId: string },
) {
  return transaction(
    db,
    async (ctx: Ctx) => {
      await recordBlob(ctx, SHA, 10);
      const page = await insertPage(ctx, {
        slug: uniq("p"),
        title: "A page",
        kind: "html",
        visibility: "private",
        ...input,
      });
      const v = await appendVersion(ctx, page, {
        kind: page.kind,
        title: page.title,
        bodySha256: SHA,
        bodySize: 10,
        authorId: input.ownerId,
        baseVersionId: null,
        forced: false,
        provenance: { actor_id: input.ownerId },
      });
      return { page: { ...page, live_version_id: v.id, live_number: 1 }, version: v };
    },
    clock,
  );
}
