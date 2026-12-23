-- 0012_search (SQLite): the chunks and their full-text index (design §6.5, D16).
-- Keep in step with 0012_search.pg.sql.
--
-- `terms` is `text` (and `heading`, or the title and slug for ordinal 0) as
-- space-separated ASCII tokens made by core/search-terms.ts, so the engine only
-- splits on spaces: Chinese, Japanese and Korean text is searchable with two
-- characters, and both engines match the same way without an extension.

CREATE TABLE search_chunks (
  id          INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  page_id     TEXT NOT NULL REFERENCES pages (id),
  version_id  TEXT NOT NULL REFERENCES versions (id),
  ordinal     INTEGER NOT NULL,                   -- 0 is the title and slug; 1, 2, … the body
  heading     TEXT,                               -- path of headings, "Numbers › Latency"
  text        TEXT NOT NULL,
  terms       TEXT NOT NULL,
  UNIQUE (page_id, ordinal)
);

CREATE VIRTUAL TABLE search_fts USING fts5 (
  terms, content = 'search_chunks', content_rowid = 'id', tokenize = 'ascii'
);
CREATE TRIGGER search_chunks_insert AFTER INSERT ON search_chunks BEGIN
  INSERT INTO search_fts (rowid, terms) VALUES (new.id, new.terms);
END;
CREATE TRIGGER search_chunks_delete AFTER DELETE ON search_chunks BEGIN
  INSERT INTO search_fts (search_fts, rowid, terms) VALUES ('delete', old.id, old.terms);
END;
CREATE TRIGGER search_chunks_update AFTER UPDATE ON search_chunks BEGIN
  INSERT INTO search_fts (search_fts, rowid, terms) VALUES ('delete', old.id, old.terms);
  INSERT INTO search_fts (rowid, terms) VALUES (new.id, new.terms);
END;
