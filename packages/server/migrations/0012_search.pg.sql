-- 0012_search (Postgres): the chunks and their full-text index (design §6.5, D16),
-- and row level security on the new tables (D29). Keep in step with
-- 0012_search.sqlite.sql, which explains `terms`.
--
-- The index is on an expression over ASCII tokens, so it needs no extension
-- (a dedicated role on a shared Supabase project can't create one) and doesn't
-- depend on the database's locale. Queries must use the same expression.

CREATE TABLE search_chunks (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  page_id     TEXT NOT NULL REFERENCES pages (id),
  version_id  TEXT NOT NULL REFERENCES versions (id),
  ordinal     INTEGER NOT NULL,                   -- 0 is the title and slug; 1, 2, … the body
  heading     TEXT,                               -- path of headings, "Numbers › Latency"
  text        TEXT NOT NULL,
  terms       TEXT NOT NULL,
  UNIQUE (page_id, ordinal)
);
CREATE INDEX search_chunks_terms ON search_chunks USING GIN (to_tsvector('simple', terms));

ALTER TABLE search_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_links ENABLE ROW LEVEL SECURITY;
