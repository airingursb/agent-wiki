import type { Db } from "../db/connect.js";
import type { Clock } from "../store/tx.js";
import { CLEANUP_JOB, cleanupHandler } from "./cleanup.js";
import type { JobHandlers } from "./worker.js";

export * from "./cleanup.js";
export * from "./queue.js";
export * from "./schedule.js";
export * from "./worker.js";

export interface JobDeps {
  db: Db;
  clock?: Clock;
  log?: (message: string) => void;
}

/** The job types `awiki server` runs (§4.5). Render and the rest register here. */
export function jobHandlers(deps: JobDeps): JobHandlers {
  const clock = deps.clock ?? { now: Date.now };
  const log = deps.log ?? (() => {});
  return {
    [CLEANUP_JOB]: cleanupHandler(deps.db, clock, log),
  };
}
