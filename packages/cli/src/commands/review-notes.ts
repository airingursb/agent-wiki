/**
 * `awiki publish --with-review-notes` (D22): the open notes of a draft's local
 * review become comments on the version just published. Which note became
 * which comment is kept in the state directory, so publishing again posts
 * only what is new.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Anchor, AwikiError } from "@awiki/core";
import type { PublishResult } from "../api-types.js";
import type { ApiClient } from "../client.js";
import type { Ctx } from "../context.js";
import { readJson, writeJson } from "../store.js";

export interface ReviewNote {
  id: string;
  by: "you" | "agent";
  body: string;
  anchor: Anchor | null;
  replies: { id: string; by: "you" | "agent"; body: string }[];
}

/** The open notes of `file`'s review, oldest first. None when it has no review. */
export async function openNotes(file: string): Promise<ReviewNote[]> {
  // Imported when needed, like the review server itself.
  const { readOpenNotes } = await import("@awiki/server/review");
  return readOpenNotes(file);
}

/** Notes and replies by the agent are posted by the same person, so they say so. */
const text = (n: { by: string; body: string }) => (n.by === "agent" ? `Agent: ${n.body}` : n.body);

export async function postNotes(
  ctx: Ctx,
  client: ApiClient,
  file: string,
  result: PublishResult,
  notes: ReviewNote[],
): Promise<{ posted: number; already: number }> {
  const page = result.page.id;
  const key = createHash("sha256").update(`${file}\n${page}`).digest("hex").slice(0, 16);
  const path = join(ctx.paths.stateDir, "review-notes", `${key}.json`);
  /** Note id → comment id. */
  const done = await readJson<Record<string, string>>(path, {});
  let posted = 0;
  let already = 0;
  const post = async (id: string, body: Record<string, unknown>): Promise<string> => {
    const before = done[id];
    if (before) {
      already++;
      return before;
    }
    const res = await client.request<{ id: string }>("POST", `/pages/${page}/comments`, {
      body,
      idempotent: true,
    });
    done[id] = res.body.id;
    await writeJson(path, done);
    posted++;
    return res.body.id;
  };
  try {
    for (const n of notes) {
      const thread = await post(n.id, {
        body: text(n),
        version: String(result.version.number),
        ...(n.anchor ? { anchor: n.anchor } : {}),
      });
      for (const r of n.replies) await post(r.id, { body: text(r), parent_id: thread });
    }
  } catch (err) {
    const why = err instanceof AwikiError ? err : null;
    throw new AwikiError(
      why?.code ?? "internal",
      `v${result.version.number} is published, but ${posted} of the review notes were posted before this: ${(err as Error).message}`,
      {
        hint: "Run the same command again to post the rest; nothing is posted twice.",
        next: [`awiki publish ${JSON.stringify(file)} --with-review-notes`],
        details: { ...(why?.details ?? {}), posted },
      },
    );
  }
  return { posted, already };
}
