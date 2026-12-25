import type { BlobStore } from "../blobs/store.js";
import type { Db } from "../db/connect.js";
import type { Clock } from "../store/tx.js";
import { CLEANUP_JOB, cleanupHandler } from "./cleanup.js";
import { RENDER_JOB, renderHandler } from "./render.js";
import type { JobHandlers } from "./worker.js";

export * from "./cleanup.js";
export * from "./queue.js";
export * from "./render.js";
export * from "./schedule.js";
export * from "./worker.js";

export interface JobDeps {
  db: Db;
  /** Needed by the render job; without it, render jobs stay queued. */
  blobs?: BlobStore;
  clock?: Clock;
  log?: (message: string) => void;
}

/** The job types `awiki server` runs (§4.5). Render and the rest register here. */
export function jobHandlers(deps: JobDeps): JobHandlers {
  const clock = deps.clock ?? { now: Date.now };
  const log = deps.log ?? (() => {});
  return {
    [CLEANUP_JOB]: cleanupHandler(deps.db, clock, log),
    ...(deps.blobs
      ? { [RENDER_JOB]: renderHandler({ db: deps.db, blobs: deps.blobs, clock }) }
      : {}),
  };
}
