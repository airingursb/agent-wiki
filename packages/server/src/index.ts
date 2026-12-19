import { API_PREFIX, VERSION } from "@awiki/core";
import { Hono } from "hono";

/** Builds the HTTP app. Kept free of listening and I/O so tests can call `app.request`. */
export function createApp(): Hono {
  const app = new Hono();
  app.get(`${API_PREFIX}/health`, (c) => c.json({ ok: true, version: VERSION }));
  app.notFound((c) =>
    c.json({ error: { code: "not_found", message: "No such route.", hint: null } }, 404),
  );
  return app;
}
