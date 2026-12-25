import { RENDER_JOB, type RenderDeps, renderHandler } from "./render.js";
import type { JobHandlers } from "./worker.js";

export * from "./queue.js";
export * from "./render.js";
export * from "./worker.js";

/**
 * The job types `awiki server` runs (§4.5). Each handler gets the server's
 * database and blob store; cleanup (#153) and the rest register here.
 */
export function jobHandlers(deps: RenderDeps): JobHandlers {
  return {
    [RENDER_JOB]: renderHandler(deps),
  };
}
