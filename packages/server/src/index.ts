import { API_PREFIX, AwikiError, toErrorBody, VERSION } from "@awiki/core";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** Builds the HTTP app. Kept free of listening and I/O so tests can call `app.request`. */
export function createApp(): Hono {
  const app = new Hono();
  app.get(`${API_PREFIX}/health`, (c) => c.json({ ok: true, version: VERSION }));
  app.notFound((c) => c.json(new AwikiError("not_found", "No such route.").toJSON(), 404));
  app.onError((err, c) => {
    const status = (err instanceof AwikiError ? err.status : 500) as ContentfulStatusCode;
    return c.json(toErrorBody(err), status);
  });
  return app;
}

export * from "./blobs/index.js";
