/**
 * Scheduling the `render` job (D42). Here rather than in `jobs/render.ts` so
 * that `appendVersion` can schedule it without the store depending on jobs.
 */
import type { Ctx } from "./context.js";
import { type Enqueued, enqueueJob } from "./jobs.js";

export const RENDER_JOB = "render";

export const renderKey = (versionId: string) => `${RENDER_JOB}:${versionId}`;

export interface RenderPayload {
  version_id: string;
}

/** Schedules the render of a version; in the publish transaction, so it exists iff the version does. */
export function enqueueRender(ctx: Ctx, versionId: string): Promise<Enqueued> {
  return enqueueJob(ctx, {
    type: RENDER_JOB,
    key: renderKey(versionId),
    payload: { version_id: versionId } satisfies RenderPayload,
  });
}
