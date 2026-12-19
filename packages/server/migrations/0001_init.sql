-- 0001_init: schema v1 for v0.1 (design §6.4, issue #5).
--
-- Portable subset (D6, design §6.1): runs unchanged on SQLite and Postgres.
--   * ids are TEXT with a type prefix (core/ids.ts)
--   * timestamps are BIGINT milliseconds since epoch, UTC (D27); BIGINT, not
--     INTEGER, because Postgres INTEGER is 32-bit and overflows on ms values
--   * byte sizes are BIGINT for the same reason
--   * booleans are INTEGER 0/1; JSON is TEXT validated by the app
--   * closed value sets are CHECK constraints, not enums
--   * every PRIMARY KEY column is also NOT NULL: SQLite allows NULL in a
--     non-INTEGER primary key unless told otherwise, Postgres never does
-- Dialect-specific objects live in NNNN_<name>.sqlite.sql / NNNN_<name>.pg.sql.
--
-- Tables are created in foreign-key order. Later-milestone tables (comments,
-- handoffs, reactions, subscriptions, share links, access requests, folders,
-- assets, search) come in their own migrations.

CREATE TABLE blobs (
  sha256      TEXT NOT NULL PRIMARY KEY,
  size        BIGINT NOT NULL,
  created_at  BIGINT NOT NULL
);

-- Identity -------------------------------------------------------------------

CREATE TABLE users (
  id             TEXT NOT NULL PRIMARY KEY,                    -- usr_…
  handle         TEXT NOT NULL UNIQUE,                -- slug rule; also the personal space name (D2)
  display_name   TEXT NOT NULL,
  email          TEXT UNIQUE,
  password_hash  TEXT,                                -- scrypt; NULL for OIDC-only users
  role           TEXT NOT NULL DEFAULT 'member'
                 CHECK (role IN ('admin', 'member', 'visitor')),
  created_at     BIGINT NOT NULL,
  disabled_at    BIGINT
);

CREATE TABLE spaces (
  id                  TEXT NOT NULL PRIMARY KEY,               -- sp_…
  name                TEXT NOT NULL UNIQUE,           -- slug rule; personal spaces use the owner's handle
  title               TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN ('personal', 'team')),
  owner_id            TEXT NOT NULL REFERENCES users (id),
  default_visibility  TEXT NOT NULL DEFAULT 'private'
                      CHECK (default_visibility IN ('private', 'internal', 'public')),
  created_at          BIGINT NOT NULL
);
-- One personal space per user (invariant I7).
CREATE UNIQUE INDEX spaces_personal ON spaces (owner_id) WHERE kind = 'personal';

CREATE TABLE sessions (                               -- browser sessions (§12.7)
  id           TEXT NOT NULL PRIMARY KEY,                      -- ses_…
  user_id      TEXT NOT NULL REFERENCES users (id),
  secret_hash  TEXT NOT NULL UNIQUE,                  -- sha256 of the cookie value
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  user_agent   TEXT
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE tokens (                                 -- API tokens for CLI, MCP, CI (§12.6)
  id            TEXT NOT NULL PRIMARY KEY,                     -- tk_…
  user_id       TEXT NOT NULL REFERENCES users (id),
  name          TEXT NOT NULL,
  secret_hash   TEXT NOT NULL UNIQUE,                 -- sha256 of awiki_…
  scopes        TEXT NOT NULL,                        -- JSON array of scopes
  space_id      TEXT REFERENCES spaces (id),          -- optional restriction to one space
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT,
  last_used_at  BIGINT,
  revoked_at    BIGINT
);
CREATE INDEX tokens_user ON tokens (user_id);

-- Pending `awiki login` browser approvals (§12.6). Not in design §6.4; added
-- because POST /auth/cli/start and /auth/cli/poll need shared state.
-- The token is minted by the poll that claims an approved row, never at
-- approval, so its plaintext is never stored:
--   UPDATE cli_logins SET consumed_at = ?, token_id = ?
--    WHERE poll_hash = ? AND approved_at IS NOT NULL AND consumed_at IS NULL
-- (1 row: insert the token in the same transaction and return it; 0 rows:
-- report the current state). A token is therefore returned at most once.
CREATE TABLE cli_logins (
  poll_hash         TEXT NOT NULL PRIMARY KEY,        -- sha256 of the poll token held by the CLI
  code              TEXT NOT NULL UNIQUE,             -- short code shown in the CLI and the browser
  client            TEXT,                             -- e.g. "awiki/0.1.0 on darwin"
  requested_scopes  TEXT NOT NULL,                    -- JSON array sent to /auth/cli/start
  user_id           TEXT REFERENCES users (id),       -- who approved or denied
  scopes            TEXT,                             -- JSON array approved, a subset of requested_scopes
  token_space_id    TEXT REFERENCES spaces (id),      -- optional space restriction chosen at approval
  token_expires_at  BIGINT,                           -- token expiry chosen at approval
  token_id          TEXT REFERENCES tokens (id),      -- set by the poll that mints the token
  created_at        BIGINT NOT NULL,
  expires_at        BIGINT NOT NULL,                  -- the login request's own expiry
  approved_at       BIGINT,
  denied_at         BIGINT,
  consumed_at       BIGINT,                           -- the poll that returned the token
  last_polled_at    BIGINT,                           -- for polling-interval enforcement (429)
  CHECK (approved_at IS NULL OR denied_at IS NULL),
  CHECK ((approved_at IS NULL) = (scopes IS NULL)),
  CHECK (consumed_at IS NULL OR (approved_at IS NOT NULL AND token_id IS NOT NULL))
);

CREATE TABLE space_members (
  space_id   TEXT NOT NULL REFERENCES spaces (id),
  user_id    TEXT NOT NULL REFERENCES users (id),
  role       TEXT NOT NULL CHECK (role IN ('viewer', 'editor', 'admin')),
  added_by   TEXT NOT NULL REFERENCES users (id),
  added_at   BIGINT NOT NULL,
  PRIMARY KEY (space_id, user_id)
);
CREATE INDEX space_members_user ON space_members (user_id);

-- Pages and versions ---------------------------------------------------------

CREATE TABLE pages (
  id               TEXT NOT NULL PRIMARY KEY,                  -- pg_…
  space_id         TEXT NOT NULL REFERENCES spaces (id),
  slug             TEXT NOT NULL,
  title            TEXT NOT NULL,                     -- mirrors the live version (D28)
  kind             TEXT NOT NULL CHECK (kind IN ('html', 'md', 'slides', 'app')),
  owner_id         TEXT NOT NULL REFERENCES users (id),
  visibility       TEXT NOT NULL
                   CHECK (visibility IN ('private', 'password', 'internal', 'public')),
  password_hash    TEXT,
  link_edit        INTEGER NOT NULL DEFAULT 0 CHECK (link_edit IN (0, 1)),
  display          TEXT NOT NULL DEFAULT '{}',        -- JSON reader chrome settings (§8.5)
  live_version_id  TEXT,                              -- NULL only inside the creating transaction
  live_number      INTEGER NOT NULL DEFAULT 0,
  created_at       BIGINT NOT NULL,
  updated_at       BIGINT NOT NULL,
  deleted_at       BIGINT,
  UNIQUE (space_id, slug),
  -- A page has a live version exactly when it has published at least once. The
  -- creating transaction inserts with live_number = 0, then sets both together.
  -- That the live version belongs to this page (I2) is app-enforced.
  CHECK ((live_number = 0 AND live_version_id IS NULL)
      OR (live_number > 0 AND live_version_id IS NOT NULL)),
  -- Invariant I4: a password hash exactly when the page is password-protected.
  CHECK ((visibility = 'password' AND password_hash IS NOT NULL)
      OR (visibility <> 'password' AND password_hash IS NULL))
);
CREATE INDEX pages_owner ON pages (owner_id, updated_at);
CREATE INDEX pages_space ON pages (space_id, updated_at);
CREATE INDEX pages_visibility ON pages (visibility, updated_at);

CREATE TABLE page_aliases (                           -- old addresses after rename / move
  space_id    TEXT NOT NULL REFERENCES spaces (id),
  slug        TEXT NOT NULL,
  page_id     TEXT NOT NULL REFERENCES pages (id),
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (space_id, slug)
);
CREATE INDEX page_aliases_page ON page_aliases (page_id);

CREATE TABLE versions (                               -- append-only (hard rule 5)
  id               TEXT NOT NULL PRIMARY KEY,                  -- v_…
  page_id          TEXT NOT NULL REFERENCES pages (id),
  number           INTEGER NOT NULL CHECK (number >= 1),
  kind             TEXT NOT NULL CHECK (kind IN ('html', 'md', 'slides', 'app')),
  title            TEXT NOT NULL,                     -- per version (D28)
  body_sha256      TEXT NOT NULL REFERENCES blobs (sha256),
  body_size        BIGINT NOT NULL,
  note             TEXT,                              -- one line: what changed
  author_id        TEXT NOT NULL REFERENCES users (id),
  token_id         TEXT REFERENCES tokens (id),       -- NULL for browser edits
  base_version_id  TEXT,                              -- what the writer saw; NULL for v1
  forced           INTEGER NOT NULL DEFAULT 0 CHECK (forced IN (0, 1)),
  provenance       TEXT NOT NULL DEFAULT '{}',        -- JSON, §7.6
  created_at       BIGINT NOT NULL,
  UNIQUE (page_id, number),
  UNIQUE (page_id, id),
  -- The base is a version of the same page (NULL skips the check).
  FOREIGN KEY (page_id, base_version_id) REFERENCES versions (page_id, id)
);

CREATE TABLE renditions (
  version_id       TEXT NOT NULL PRIMARY KEY REFERENCES versions (id),
  renderer         TEXT NOT NULL,                     -- e.g. "core@0.1.0"; re-render when it changes
  title            TEXT,
  markdown_sha256  TEXT NOT NULL REFERENCES blobs (sha256),
  data_sha256      TEXT NOT NULL REFERENCES blobs (sha256),
  checks           TEXT NOT NULL,                     -- JSON array of RenditionCheck
  created_at       BIGINT NOT NULL
);

-- Access ---------------------------------------------------------------------

CREATE TABLE grants (                                 -- per-page user grants (§12.5, D26)
  page_id     TEXT NOT NULL REFERENCES pages (id),
  user_id     TEXT NOT NULL REFERENCES users (id),
  scope       TEXT NOT NULL CHECK (scope IN ('read', 'edit')),
  granted_by  TEXT NOT NULL REFERENCES users (id),
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (page_id, user_id)
);
CREATE INDEX grants_user ON grants (user_id);

-- Jobs and idempotency -------------------------------------------------------
-- `events` (the outbox) needs an auto-increment sequence, which is dialect
-- specific: see 0002_events.sqlite.sql / 0002_events.pg.sql.

CREATE TABLE jobs (
  id            TEXT NOT NULL PRIMARY KEY,                     -- job_…
  key           TEXT NOT NULL UNIQUE,                 -- e.g. render:v_…, makes scheduling idempotent
  type          TEXT NOT NULL,
  payload       TEXT NOT NULL,                        -- JSON
  state         TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  run_after     BIGINT NOT NULL,
  locked_until  BIGINT,
  last_error    TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL
);
CREATE INDEX jobs_ready ON jobs (state, run_after);

-- The key row is inserted in the same transaction as the write it records.
-- A concurrent retry then blocks on the primary key, fails with a unique
-- violation once the first commits, rolls back its own write and replays the
-- stored response. Writing the row after commit would let a racing retry run
-- the write twice (for POST /pages: a second page at slug-2).
CREATE TABLE idempotency_keys (                       -- §9.4, kept 7 days (D4)
  actor_id        TEXT NOT NULL,                      -- usr_… (anonymous actors cannot write)
  key             TEXT NOT NULL,
  method          TEXT NOT NULL,
  route           TEXT NOT NULL,
  request_sha256  TEXT NOT NULL,
  status          INTEGER NOT NULL,
  response        TEXT NOT NULL,                      -- JSON body as sent
  created_at      BIGINT NOT NULL,
  expires_at      BIGINT NOT NULL,
  PRIMARY KEY (actor_id, key)
);
CREATE INDEX idempotency_keys_expiry ON idempotency_keys (expires_at);
