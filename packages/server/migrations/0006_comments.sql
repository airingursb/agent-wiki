-- 0006_comments: anchored comment threads and reactions (design §11.1–11.2, DECISIONS D32).
--
-- A thread is a root comment (anchor, state) plus replies. Bodies are
-- untrusted Markdown (hard rule 8 when handed to agents). Comments are soft
-- deleted so replies keep their place. Handoffs (§11.5) come in their own
-- migration.

CREATE TABLE comments (
  id                 TEXT NOT NULL PRIMARY KEY,                 -- cm_…
  page_id            TEXT NOT NULL REFERENCES pages (id),
  thread_id          TEXT NOT NULL,                             -- the root's id (itself for roots)
  parent_id          TEXT REFERENCES comments (id),             -- NULL for roots
  author_id          TEXT NOT NULL REFERENCES users (id),
  token_id           TEXT REFERENCES tokens (id),               -- set when written through a token
  body               TEXT NOT NULL,                             -- Markdown, ≤ 10,000 chars
  anchor             TEXT,                                      -- JSON (§11.2), roots only, ≤ 4 KiB
  anchor_version_id  TEXT REFERENCES versions (id),             -- version the anchor was made on, roots only
  state              TEXT CHECK (state IN ('open', 'resolved')),-- roots only; NULL for replies
  resolved_by        TEXT REFERENCES users (id),
  resolved_note      TEXT,                                      -- ≤ 500 chars
  resolved_at        BIGINT,
  created_at         BIGINT NOT NULL,
  edited_at          BIGINT,
  deleted_at         BIGINT,
  CHECK ((parent_id IS NULL) = (state IS NOT NULL))
);
CREATE INDEX comments_page ON comments (page_id, thread_id, created_at);
CREATE INDEX comments_roots ON comments (page_id, created_at, id) WHERE parent_id IS NULL;

CREATE TABLE reactions (
  comment_id  TEXT NOT NULL REFERENCES comments (id),
  user_id     TEXT NOT NULL REFERENCES users (id),
  name        TEXT NOT NULL CHECK (name IN ('+1', '-1', 'heart', 'tada', 'laugh', 'confused', 'eyes', 'rocket', 'check')),
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (comment_id, user_id, name)
);
