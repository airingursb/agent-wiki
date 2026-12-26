import { API_PREFIX, AwikiError, newId, toErrorBody, VERSION } from "@awiki/core";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { sql } from "kysely";
import { OutboxTail } from "./events/tail.js";
import { ANONYMOUS, authMiddleware } from "./http/auth.js";
import type { AppDeps, AppEnv } from "./http/env.js";
import { loginLimiter } from "./http/login-limiter.js";
import { accountRoutes } from "./routes/accounts.js";
import { assetRoutes } from "./routes/assets.js";
import { authRoutes } from "./routes/auth.js";
import { blobRoutes } from "./routes/blobs.js";
import { commentRoutes } from "./routes/comments.js";
import { contentAccessRoutes, unlockLimiter } from "./routes/content-access.js";
import { eventRoutes } from "./routes/events.js";
import { exportRoutes } from "./routes/exports.js";
import { folderRoutes } from "./routes/folders.js";
import { grantRoutes } from "./routes/grants.js";
import { handoffRoutes } from "./routes/handoffs.js";
import { inviteLimiter, inviteRoutes } from "./routes/invites.js";
import { loginPages } from "./routes/login-pages.js";
import { metricsRoutes } from "./routes/metrics.js";
import { notificationRoutes } from "./routes/notifications.js";
import { pageRoutes } from "./routes/pages.js";
import { readerRoutes } from "./routes/reader.js";
import { searchRoutes } from "./routes/search.js";
import { sharingLimiters, sharingRoutes } from "./routes/sharing.js";
import { spaceRoutes } from "./routes/spaces.js";
import { tokenRoutes } from "./routes/tokens.js";
import { versionRoutes } from "./routes/versions.js";
import { SearchIndexer } from "./search/indexer.js";

export type { AppDeps, AppEnv, Auth } from "./http/env.js";

/**
 * Builds the HTTP app. Kept free of listening and I/O so tests can call
 * `app.request`. Without `deps` only the health route exists, which is what
 * the process-level tests need before a database is configured.
 */
export function createApp(deps?: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    const requestId = newId("request");
    c.set("requestId", requestId);
    c.set("auth", ANONYMOUS);
    c.header("X-Request-Id", requestId);
    await next();
  });
  app.get(`${API_PREFIX}/health`, (c) => c.json({ ok: true, version: VERSION }));
  if (deps) {
    // Before auth: readiness needs no credentials and must not touch sessions.
    app.get(`${API_PREFIX}/ready`, async (c) => {
      try {
        await sql`select 1`.execute(deps.db.kysely);
        await deps.blobs.ready();
      } catch {
        const err = new AwikiError("unavailable", "The database or blob store is not reachable.", {
          hint: "Check the server logs and the database and blob store settings.",
          retryable: true,
        });
        return c.json(err.toBody(c.get("requestId")), 503);
      }
      return c.json({ ok: true });
    });
    const indexer = deps.indexer ?? new SearchIndexer(deps);
    app.use(`${API_PREFIX}/pages/*`, async (c, next) => {
      await next();
      if (c.req.method !== "GET" && c.res.ok) indexer.wake();
    });
    app.use(authMiddleware(deps));
    metricsRoutes(app, deps);
    const failures = loginLimiter(deps.clock);
    authRoutes(app, deps, failures);
    tokenRoutes(app, deps);
    accountRoutes(app, deps, failures);
    inviteRoutes(app, deps, inviteLimiter(deps.clock));
    folderRoutes(app, deps);
    spaceRoutes(app, deps);
    commentRoutes(app, deps);
    const sharing = sharingLimiters(deps.clock);
    // One outbox poller wakes every waiting stream and watch (§15.2).
    const tail = new OutboxTail(deps.db, deps.config.events?.pollMs ?? 250);
    eventRoutes(app, deps, tail);
    handoffRoutes(app, deps, tail);
    notificationRoutes(app, deps);
    pageRoutes(app, deps);
    versionRoutes(app, deps);
    assetRoutes(app, deps);
    blobRoutes(app, deps);
    exportRoutes(app, deps);
    grantRoutes(app, deps);
    sharingRoutes(app, deps, sharing);
    searchRoutes(app, deps);
    loginPages(app, deps, failures);
    const unlockFailures = unlockLimiter(deps.clock);
    contentAccessRoutes(app, deps, unlockFailures);
    readerRoutes(app, deps, unlockFailures, sharing.request);
  }
  app.notFound((c) =>
    c.json(new AwikiError("not_found", "No such route.").toBody(c.get("requestId") ?? null), 404),
  );
  app.onError((err, c) => {
    if (process.env.DBG) console.log(err);
    const status = (err instanceof AwikiError ? err.status : 500) as ContentfulStatusCode;
    const requestId = c.get("requestId") ?? null;
    if (requestId) c.header("X-Request-Id", requestId);
    if (err instanceof AwikiError && err.code === "rate_limited") {
      const ms = Number((err.details as { retry_after_ms?: number } | undefined)?.retry_after_ms);
      if (Number.isFinite(ms)) c.header("Retry-After", String(Math.max(1, Math.ceil(ms / 1000))));
    }
    return c.json(toErrorBody(err, requestId), status);
  });
  return app;
}

export * from "./auth/password.js";
export * from "./blobs/index.js";
export * from "./config.js";
export * from "./content/app.js";
export * from "./content/pass.js";
export * from "./db/connect.js";
export * from "./db/migrate.js";
export type { Database } from "./db/schema.js";
export * from "./jobs/index.js";
export { Embedder, type EmbeddingsConfig } from "./search/embedder.js";
export { SearchIndexer } from "./search/indexer.js";
export { Vectors } from "./search/vectors.js";
export * from "./store/index.js";
