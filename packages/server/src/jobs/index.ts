import type { BlobStore } from "../blobs/store.js";
import { pageFetch } from "../browser/index.js";
import type { ServerConfig } from "../config.js";
import type { Db } from "../db/connect.js";
import type { AppDeps } from "../http/env.js";
import { COVER_JOB, CROP_JOB, PDF_JOB } from "../store/exports.js";
import type { Clock } from "../store/tx.js";
import { appText } from "./app-text.js";
import { CLEANUP_JOB, cleanupHandler } from "./cleanup.js";
import { coverHandler, cropHandler, pdfHandler } from "./export.js";
import { RENDER_JOB, type RenderDeps, renderHandler } from "./render.js";
import type { JobHandlers } from "./worker.js";

export * from "./cleanup.js";
export * from "./export.js";
export * from "./queue.js";
export * from "./render.js";
export * from "./schedule.js";
export * from "./worker.js";

export interface JobDeps {
  db: Db;
  /** Needed by the render job; without it, render jobs stay queued. */
  blobs?: BlobStore;
  /** With it, covers are made and, given a browser, PDFs and the text of apps. */
  config?: ServerConfig;
  chromium?: AppDeps["chromium"];
  indexer?: RenderDeps["indexer"];
  clock?: Clock;
  log?: (message: string) => void;
}

/** The job types `awiki server` runs (§4.5). Render and the rest register here. */
export function jobHandlers(deps: JobDeps): JobHandlers {
  const clock = deps.clock ?? { now: Date.now };
  const log = deps.log ?? (() => {});
  const handlers: JobHandlers = { [CLEANUP_JOB]: cleanupHandler(deps.db, clock, log) };
  const { db, blobs, config, chromium } = deps;
  if (!blobs) return handlers;
  if (!config) return { ...handlers, [RENDER_JOB]: renderHandler({ db, blobs, clock }) };
  const appDeps: AppDeps = { db, blobs, config, clock };
  const fetch = pageFetch(appDeps);
  const app = chromium
    ? ({ app: (v, signal) => appText(chromium, appDeps, fetch, v, signal) } satisfies Pick<
        RenderDeps,
        "app"
      >)
    : {};
  return {
    ...handlers,
    [RENDER_JOB]: renderHandler({
      db,
      blobs,
      clock,
      ...app,
      ...(deps.indexer ? { indexer: deps.indexer } : {}),
    }),
    [COVER_JOB]: coverHandler({ deps: appDeps, chromium: chromium ?? null, fetch }),
    // Without a browser nothing asks for PDFs or pictures; ones asked for before stay queued.
    ...(chromium
      ? {
          [PDF_JOB]: pdfHandler({ deps: appDeps, chromium, fetch }),
          [CROP_JOB]: cropHandler({ deps: appDeps, chromium, fetch }),
        }
      : {}),
  };
}
