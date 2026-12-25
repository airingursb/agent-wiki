import type { JobHandlers } from "./worker.js";

export * from "./queue.js";
export * from "./worker.js";

/**
 * The job types `awiki server` runs (§4.5). Empty until the first one lands:
 * cleanup (#153), render and the rest register here.
 */
export const JOB_HANDLERS: JobHandlers = {};
