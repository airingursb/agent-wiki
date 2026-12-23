-- 0014_page_vectors: what semantic search compares (design §13.2, §13.3, D41).
--
-- One row per page, for its live version, holding a vector for each body chunk
-- of `search_chunks` in order (ordinal 1, 2, …), one after the other. A vector
-- is one signed byte per dimension, scaled so that its largest is 127; only its
-- direction means anything. `hashes` lets a new version
-- reuse the vectors of sections that didn't change. Empty unless the operator
-- configures an embeddings provider; the table can be emptied at any time and
-- is filled again.
--
-- BYTEA is Postgres's type name; SQLite stores the bytes as they are under any
-- name.
CREATE TABLE page_vectors (
  page_id     TEXT NOT NULL PRIMARY KEY REFERENCES pages (id),
  version_id  TEXT NOT NULL REFERENCES versions (id),
  model       TEXT NOT NULL,                      -- provider's model and dimensions, "name/512"
  indexer     TEXT NOT NULL,                      -- the search_pages.indexer its chunks came from
  dims        INTEGER NOT NULL CHECK (dims > 0),
  hashes      TEXT NOT NULL,                      -- JSON: one short hash per chunk
  vectors     BYTEA NOT NULL,                     -- dims bytes per chunk
  created_at  BIGINT NOT NULL
);
