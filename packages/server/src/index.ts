import { API_PREFIX, AwikiError, newId, toErrorBody, VERSION } from "@awiki/core";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export interface AppEnv {
  Variables: { requestId: string };
}

/** Builds the HTTP app. Kept free of listening and I/O so tests can call `app.request`. */
export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    const requestId = newId("request");
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);
    await next();
  });
  app.get(`${API_PREFIX}/health`, (c) => c.json({ ok: true, version: VERSION }));
  app.notFound((c) =>
    c.json(new AwikiError("not_found", "No such route.").toBody(c.get("requestId") ?? null), 404),
  );
  app.onError((err, c) => {
    const status = (err instanceof AwikiError ? err.status : 500) as ContentfulStatusCode;
    const requestId = c.get("requestId") ?? null;
    if (requestId) c.header("X-Request-Id", requestId);
    return c.json(toErrorBody(err, requestId), status);
  });
  return app;
}

export * from "./blobs/index.js";
export * from "./db/connect.js";
export * from "./db/migrate.js";
export type { Database } from "./db/schema.js";
export * from "./store/index.js";
