# 6. Data model

## 6.1 Principles

1. **Metadata in the DB, bytes in the blob store.** Rows hold sha256 pointers; bodies, renditions, assets and app files are blobs (§6.2).
2. **Versions are append-only.** A `versions` row is never updated; "edit" means a new row (AGENTS.md hard rule 5).
3. **Portable SQL.** One migration set runs on SQLite and Postgres (hard rule 10). To make that possible:
   - ids are `TEXT`; timestamps are `BIGINT` milliseconds since epoch (UTC), as are byte sizes (Postgres `INTEGER` is 32-bit and overflows on ms values);
   - booleans are `INTEGER` 0/1; JSON is `TEXT` validated by the app;
   - closed value sets are `CHECK (col IN (…))`; no enums, no arrays, no dialect-specific defaults;
   - the only dialect-specific objects are auto-increment sequences (`events.seq`) and full-text and vector indexes, kept in per-dialect migration file pairs (§6.5, `packages/server/migrations/README.md`).
4. **Soft delete where people can undo**: pages, comments, assets carry `deleted_at`.
5. **Denormalise the live pointer**: `pages.live_version_id` / `live_number` avoid a max() on every read.

## 6.2 Blobs

Content-addressed storage, merged in #18 (`packages/server/src/blobs`). A blob is named by the sha256 of its bytes; `<root>/<aa>/<bb>/<sha256>` on disk; the same layout as object keys on S3. Reads re-hash and fail on corruption.

A `blobs` table records which blobs exist and their size, for quotas, app bundle uploads ("which of these do you already have?") and later garbage collection:

```sql
CREATE TABLE blobs (
  sha256      TEXT PRIMARY KEY,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
```

Garbage collection (blobs referenced by no version, rendition or asset for 30 days) is a later job; v0.x never deletes blobs.

## 6.3 Entity overview

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o{ tokens : owns
  users ||--o{ space_members : in
  spaces ||--o{ space_members : has
  spaces ||--o{ pages : contains
  spaces ||--o{ page_aliases : keeps
  pages ||--o{ versions : has
  versions ||--o| renditions : derives
  pages ||--o{ grants : has
  pages ||--o{ share_links : has
  pages ||--o{ access_requests : receives
  spaces ||--o{ folders : has
  folders ||--o{ folder_items : lists
  pages ||--o{ folder_items : in
  pages ||--o{ comments : has
  comments ||--o{ reactions : has
  comments ||--o{ handoffs : spawns
  pages ||--o{ assets : uses
  pages ||--o{ subscriptions : watched
  events }o--|| pages : about
```

## 6.4 Tables (draft of `0001_init.sql`)

This was the starting point for the schema issue (#5). The contract is now `packages/server/migrations/` (`0001_init.sql`, `0002_events.{sqlite,pg}.sql`, …, `0004_accounts.sql`); where it differs from the SQL below (`BIGINT` timestamps, `CHECK` constraints, extra indexes, the `cli_logins` table for `awiki login`), the migration wins. Tables marked *(v0.2)*, *(v0.3)*, *(v0.4)* can be left out of the first migration. Tables are grouped by topic here; in the migration file, create them in dependency order (Postgres checks foreign keys at `CREATE`): `users`, `spaces`, `sessions`, `tokens`, `space_members`, `pages`, `versions`, then the rest.

### Identity

```sql
CREATE TABLE users (
  id             TEXT PRIMARY KEY,               -- usr_…
  handle         TEXT NOT NULL UNIQUE,           -- [a-z0-9-], also the personal space name
  display_name   TEXT NOT NULL,
  email          TEXT UNIQUE,
  password_hash  TEXT,                            -- scrypt; NULL for OIDC-only users
  role           TEXT NOT NULL DEFAULT 'member',  -- admin | member | visitor
  created_at     INTEGER NOT NULL,
  disabled_at    INTEGER
);

CREATE TABLE sessions (                           -- browser sessions
  id           TEXT PRIMARY KEY,                  -- ses_…
  user_id      TEXT NOT NULL REFERENCES users(id),
  secret_hash  TEXT NOT NULL UNIQUE,              -- sha256 of the cookie value
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  user_agent   TEXT,
  last_seen_at INTEGER                            -- 0004, D30; written at most once a minute
);

CREATE TABLE invites (                            -- 0004, D30: single-use sign-up links
  id           TEXT PRIMARY KEY,                  -- inv_…
  secret_hash  TEXT NOT NULL UNIQUE,              -- sha256 of the code in the link
  role         TEXT NOT NULL,                     -- admin | member | visitor
  note         TEXT,                              -- admins only
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  used_by      TEXT REFERENCES users(id),
  used_at      INTEGER,
  revoked_at   INTEGER
);

CREATE TABLE tokens (                             -- API tokens for CLI, MCP, CI
  id            TEXT PRIMARY KEY,                 -- tk_…
  user_id       TEXT NOT NULL REFERENCES users(id),
  name          TEXT NOT NULL,
  secret_hash   TEXT NOT NULL UNIQUE,             -- sha256 of awiki_…
  scopes        TEXT NOT NULL,                    -- JSON array, §12.6
  space_id      TEXT REFERENCES spaces(id),       -- optional restriction
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,
  last_used_at  INTEGER,
  revoked_at    INTEGER
);
```

### Spaces and pages

```sql
CREATE TABLE spaces (
  id                  TEXT PRIMARY KEY,           -- sp_…
  name                TEXT NOT NULL UNIQUE,       -- [a-z0-9-]; personal spaces use the user handle
  title               TEXT NOT NULL,
  kind                TEXT NOT NULL,              -- personal | team
  owner_id            TEXT NOT NULL REFERENCES users(id),
  default_visibility  TEXT NOT NULL DEFAULT 'private',
  created_at          INTEGER NOT NULL
);

CREATE TABLE space_members (
  space_id   TEXT NOT NULL REFERENCES spaces(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL,                       -- viewer | editor | admin
  added_by   TEXT NOT NULL REFERENCES users(id),
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (space_id, user_id)
);

CREATE TABLE pages (
  id               TEXT PRIMARY KEY,              -- pg_…
  space_id         TEXT NOT NULL REFERENCES spaces(id),
  slug             TEXT NOT NULL,
  title            TEXT NOT NULL,
  kind             TEXT NOT NULL,                 -- kind of the live version
  owner_id         TEXT NOT NULL REFERENCES users(id),
  visibility       TEXT NOT NULL,                 -- private | password | internal | public
  password_hash    TEXT,                          -- set iff visibility = password
  link_edit        INTEGER NOT NULL DEFAULT 0,    -- signed-in viewers may edit (§12.2)
  display          TEXT NOT NULL DEFAULT '{}',    -- JSON reader chrome settings (§8.5)
  live_version_id  TEXT,                          -- NULL only inside the creating transaction
  live_number      INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  deleted_at       INTEGER,
  UNIQUE (space_id, slug)
);
CREATE INDEX pages_owner ON pages (owner_id, updated_at);
CREATE INDEX pages_space ON pages (space_id, updated_at);

CREATE TABLE page_aliases (                       -- old addresses after rename / move
  space_id    TEXT NOT NULL REFERENCES spaces(id),
  slug        TEXT NOT NULL,
  page_id     TEXT NOT NULL REFERENCES pages(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (space_id, slug)
);

CREATE TABLE versions (
  id               TEXT PRIMARY KEY,              -- v_…
  page_id          TEXT NOT NULL REFERENCES pages(id),
  number           INTEGER NOT NULL,              -- 1, 2, 3 … per page
  kind             TEXT NOT NULL,
  title            TEXT NOT NULL,
  body_sha256      TEXT NOT NULL,                 -- html/md body, or app manifest blob
  body_size        INTEGER NOT NULL,
  note             TEXT,                          -- one line: what changed
  author_id        TEXT NOT NULL REFERENCES users(id),
  token_id         TEXT REFERENCES tokens(id),    -- NULL for browser edits
  base_version_id  TEXT REFERENCES versions(id),  -- what the writer saw; NULL for v1
  forced           INTEGER NOT NULL DEFAULT 0,    -- published with --force over a newer version
  provenance       TEXT NOT NULL DEFAULT '{}',    -- JSON, §7.6
  created_at       INTEGER NOT NULL,
  UNIQUE (page_id, number)
);

CREATE TABLE renditions (
  version_id        TEXT PRIMARY KEY REFERENCES versions(id),
  renderer          TEXT NOT NULL,                -- e.g. "core@0.1.0"; re-render when it changes
  title             TEXT,
  markdown_sha256   TEXT NOT NULL,
  data_sha256       TEXT NOT NULL,                -- JSON array of RenditionData
  checks            TEXT NOT NULL,                -- JSON array of RenditionCheck
  created_at        INTEGER NOT NULL
);
```

### Access

```sql
CREATE TABLE grants (
  page_id       TEXT NOT NULL REFERENCES pages(id),
  user_id       TEXT NOT NULL REFERENCES users(id),
  scope         TEXT NOT NULL,                    -- read | edit
  granted_by    TEXT NOT NULL REFERENCES users(id),
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (page_id, user_id)
);

CREATE TABLE share_links (                        -- (v0.3) one-time redeemable grants; as shipped: 0011_sharing (D38)
  id           TEXT PRIMARY KEY,                  -- sl_…
  page_id      TEXT NOT NULL REFERENCES pages(id),
  secret_hash  TEXT NOT NULL UNIQUE,
  scope        TEXT NOT NULL,
  max_uses     INTEGER NOT NULL DEFAULT 1,
  uses         INTEGER NOT NULL DEFAULT 0,
  expires_at   INTEGER,
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL,
  revoked_at   INTEGER
);

CREATE TABLE access_requests (                    -- (v0.3)
  id            TEXT PRIMARY KEY,                 -- ar_…
  page_id       TEXT NOT NULL REFERENCES pages(id),
  requester_id  TEXT NOT NULL REFERENCES users(id),
  scope         TEXT NOT NULL,
  message       TEXT,
  state         TEXT NOT NULL,                    -- pending | approved | rejected | withdrawn
  decided_by    TEXT REFERENCES users(id),
  decided_at    INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX access_requests_open ON access_requests (page_id, requester_id) WHERE state = 'pending';
```

Partial indexes (`WHERE …`) are supported by both SQLite and Postgres.

### Organisation

```sql
CREATE TABLE folders (                            -- 0005, D31 (moved from v0.3)
  id          TEXT PRIMARY KEY,                   -- fd_…
  space_id    TEXT NOT NULL REFERENCES spaces(id),
  parent_id   TEXT REFERENCES folders(id),
  name        TEXT NOT NULL,                      -- 1–24 chars
  depth       INTEGER NOT NULL,                   -- 1..3
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  UNIQUE (space_id, parent_id, name)
);

CREATE TABLE folder_items (
  folder_id  TEXT NOT NULL REFERENCES folders(id),
  page_id    TEXT NOT NULL REFERENCES pages(id),
  added_by   TEXT NOT NULL REFERENCES users(id),
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (folder_id, page_id)
);
```

`UNIQUE (space_id, parent_id, name)` treats NULL parents as distinct in both engines; top-level uniqueness is enforced by the app (D14).

### Comments and the agent loop (v0.2)

Comments and reactions are in `0006_comments` (D32), where `state` is NULL on replies and reactions store a `name` from a fixed set instead of an emoji; handoffs are `0010_handoffs` (D21), which adds `agent_note`, `claimed_session` and `lease_until` to the draft below and keeps one unfinished handoff per thread with a partial unique index.

```sql
CREATE TABLE comments (
  id                 TEXT PRIMARY KEY,            -- cm_…
  page_id            TEXT NOT NULL REFERENCES pages(id),
  thread_id          TEXT NOT NULL,               -- id of the root comment (itself for roots)
  parent_id          TEXT REFERENCES comments(id),
  author_id          TEXT NOT NULL REFERENCES users(id),
  token_id           TEXT REFERENCES tokens(id),
  body               TEXT NOT NULL,               -- Markdown, ≤ 10,000 chars
  anchor             TEXT,                        -- JSON, roots only, §11.2
  anchor_version_id  TEXT REFERENCES versions(id),-- version the anchor was made on
  state              TEXT NOT NULL DEFAULT 'open',-- roots only: open | resolved
  resolved_by        TEXT REFERENCES users(id),
  resolved_note      TEXT,
  resolved_at        INTEGER,
  created_at         INTEGER NOT NULL,
  edited_at          INTEGER,
  deleted_at         INTEGER
);
CREATE INDEX comments_page ON comments (page_id, thread_id, created_at);

CREATE TABLE reactions (
  comment_id  TEXT NOT NULL REFERENCES comments(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  emoji       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id, emoji)
);

CREATE TABLE handoffs (
  id                 TEXT PRIMARY KEY,            -- ho_…
  page_id            TEXT NOT NULL REFERENCES pages(id),
  thread_id          TEXT NOT NULL REFERENCES comments(id),
  requested_by       TEXT NOT NULL REFERENCES users(id),
  target_user_id     TEXT NOT NULL REFERENCES users(id),
  target_session     TEXT,                        -- agent session id from provenance, if known
  state              TEXT NOT NULL,               -- pending | claimed | working | done | failed | expired
  claimed_by_token   TEXT REFERENCES tokens(id),
  note               TEXT,
  result_version_id  TEXT REFERENCES versions(id),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  expires_at         INTEGER NOT NULL
);
CREATE INDEX handoffs_target ON handoffs (target_user_id, state);
```

### Assets (v0.4)

```sql
CREATE TABLE assets (                            -- (0016, D44)
  id          TEXT PRIMARY KEY,                   -- ast_…
  sha256      TEXT NOT NULL REFERENCES blobs(sha256),
  size        INTEGER NOT NULL,
  mime        TEXT NOT NULL,                      -- from the bytes
  filename    TEXT,
  alt         TEXT,
  owner_id    TEXT NOT NULL REFERENCES users(id),
  space_id    TEXT NOT NULL REFERENCES spaces(id),-- whose quota it uses
  page_id     TEXT REFERENCES pages(id),          -- read access follows this page; null: owner only
  created_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);

CREATE TABLE version_assets (                    -- which assets a version shows; written at publish
  version_id  TEXT NOT NULL REFERENCES versions(id),
  asset_id    TEXT NOT NULL REFERENCES assets(id),
  PRIMARY KEY (version_id, asset_id)
);
```

### App files (v0.4)

```sql
CREATE TABLE version_files (                     -- (0017, D45) the blobs an app version's manifest names
  version_id  TEXT NOT NULL REFERENCES versions(id),
  sha256      TEXT NOT NULL REFERENCES blobs(sha256),
  PRIMARY KEY (version_id, sha256)
);

CREATE TABLE blob_uploads (                      -- files are sent ahead of the publish; kept 7 days
  user_id     TEXT NOT NULL REFERENCES users(id),
  sha256      TEXT NOT NULL REFERENCES blobs(sha256),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, sha256)
);
```

### PDFs and covers (v0.4)

```sql
CREATE TABLE version_exports (                   -- (0018, D47) made once per version and kind
  version_id  TEXT NOT NULL REFERENCES versions(id),
  kind        TEXT NOT NULL,                      -- cover | pdf:<paper>[:landscape]
  sha256      TEXT NOT NULL REFERENCES blobs(sha256),
  size        INTEGER NOT NULL,
  mime        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (version_id, kind)
);
```

### Events, jobs, idempotency

```sql
CREATE TABLE events (                             -- the outbox, §15.1
  seq         INTEGER PRIMARY KEY,                -- SQLite rowid / PG identity (per-dialect DDL)
  id          TEXT NOT NULL UNIQUE,               -- ev_…
  type        TEXT NOT NULL,                      -- page.published, comment.created, …
  page_id     TEXT,
  actor_id    TEXT,
  payload     TEXT NOT NULL,                      -- JSON
  created_at  INTEGER NOT NULL
);

CREATE TABLE subscriptions (                      -- (v0.2, 0009; no per-type column, D37)
  user_id     TEXT NOT NULL REFERENCES users(id),
  page_id     TEXT NOT NULL REFERENCES pages(id),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, page_id)
);

CREATE TABLE jobs (
  id            TEXT PRIMARY KEY,                 -- job_…
  key           TEXT NOT NULL UNIQUE,             -- e.g. render:v_…, makes scheduling idempotent
  type          TEXT NOT NULL,
  payload       TEXT NOT NULL,
  state         TEXT NOT NULL,                    -- queued | running | done | failed
  attempts      INTEGER NOT NULL DEFAULT 0,
  run_after     INTEGER NOT NULL,
  locked_until  INTEGER,
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX jobs_ready ON jobs (state, run_after);

CREATE TABLE idempotency_keys (                   -- §9.4
  actor_id         TEXT NOT NULL,
  key              TEXT NOT NULL,
  method           TEXT NOT NULL,
  route            TEXT NOT NULL,
  request_sha256   TEXT NOT NULL,
  status           INTEGER NOT NULL,
  response         TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  PRIMARY KEY (actor_id, key)
);
```

## 6.5 Search indexes (per dialect)

Search reads renditions split into **chunks** (§13.2). As shipped: `0012_search` (D16, D39).

| Table | Holds |
| --- | --- |
| `search_pages` | Which version, slug and indexer revision each page was indexed with; a page whose live state differs is indexed again |
| `search_chunks` | `page_id`, `version_id`, `ordinal` (0 = title and slug), `heading`, `text`, and `terms`: the same text as ASCII tokens |
| `page_refs` | Links from a page's live version to another page, for related pages (§13.4) |
| `page_links` | The author's links to outside work (§15.6) |

Per-dialect files add the text index over `terms`:

| | SQLite (`0012_search.sqlite.sql`) | Postgres (`0012_search.pg.sql`) |
| --- | --- | --- |
| Full text | `CREATE VIRTUAL TABLE search_fts USING fts5(terms, content='search_chunks', content_rowid='id', tokenize='ascii')` + triggers | GIN index on `to_tsvector('simple', terms)` |

`terms` is made by `core/search-terms.ts`, which splits Chinese, Japanese and Korean text into pairs of characters, so neither engine needs a CJK tokenizer or an extension (D16).

`page_vectors` (`0014_page_vectors`, D41) holds the embeddings of a page's chunks when a provider is configured: plain bytes, compared in the server process.

## 6.6 Invariants

| # | Invariant | Enforced by |
| --- | --- | --- |
| I1 | `versions.number` is 1..N without gaps per page | Insert in the publish transaction with `number = pages.live_number + 1` and a CAS on `pages.live_number` (§7.3) |
| I2 | `pages.live_version_id` points to a version of the same page | Same transaction; `CHECK` that `live_version_id` is set iff `live_number > 0` |
| I3 | Every `versions.body_sha256` exists in the blob store | Blob written before the transaction |
| I4 | `password_hash IS NOT NULL` iff `visibility = 'password'` | App check + test |
| I5 | A thread's `state` lives on its root only | App check |
| I6 | An alias never shadows a live page address | Rename/move transaction deletes conflicting alias; publish to an aliased address takes over the slug only with `--slug` explicitly (D13) |
| I7 | Personal space name = user handle; one personal space per user | Created with the user in one transaction; partial unique index for one per user |
