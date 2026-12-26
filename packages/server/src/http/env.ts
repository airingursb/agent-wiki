import type { Actor } from "@awiki/core";
import type { BlobStore } from "../blobs/index.js";
import type { Chromium } from "../browser/chromium.js";
import type { ServerConfig } from "../config.js";
import type { Db } from "../db/connect.js";
import type { SessionsTable, TokensTable, UsersTable } from "../db/schema.js";
import type { SearchIndexer } from "../search/indexer.js";
import type { Vectors } from "../search/vectors.js";
import type { Clock } from "../store/tx.js";

/** What the routes run against. Tests pass an in-memory SQLite DB and a temp blob dir. */
export interface AppDeps {
  db: Db;
  blobs: BlobStore;
  config: ServerConfig;
  clock?: Clock;
  /** Keeps the search index up to date. `createApp` makes one when absent. */
  indexer?: SearchIndexer;
  /** Semantic search, when an embeddings provider is configured (D41). */
  vectors?: Vectors;
  /** The headless browser for PDFs, covers and the text of apps, when there is one (§14.7). */
  chromium?: Chromium;
}

/** Who is calling, as decided by the auth middleware (§4.4 step 1). */
export interface Auth {
  actor: Actor;
  user: UsersTable | null;
  token: TokensTable | null;
  session: SessionsTable | null;
  /**
   * A session cookie came with a state-changing request whose `Origin` was
   * not the app origin, so it was ignored (CSRF, §16.3). Used for the hint.
   */
  cookieIgnored: boolean;
}

export interface AppEnv {
  Variables: { requestId: string; auth: Auth };
}
