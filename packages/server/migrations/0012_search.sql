-- 0012_search: what the search index covers, and page links (design §6.5, §13.2,
-- §13.4, §15.6, D16, D39). The index itself is in the dialect files.
--
-- `search_pages` records what was indexed for a page. A page needs indexing when
-- its live version, slug or the indexer differs from this row (or there is no
-- row), so indexing needs no job queue: any instance can compare and catch up,
-- after a crash or an upgrade too. Deleted pages keep their rows; every search
-- filters through `readableWhere` instead.
--
-- `page_refs` are links from one page's live version to another awiki page, for
-- related pages. `page_links` are the author's links to outside work.

CREATE TABLE search_pages (
  page_id     TEXT NOT NULL PRIMARY KEY REFERENCES pages (id),
  version_id  TEXT NOT NULL REFERENCES versions (id),
  slug        TEXT NOT NULL,                      -- as indexed
  indexer     TEXT NOT NULL,                      -- tokenizer and chunker revision
  indexed_at  BIGINT NOT NULL
);

CREATE TABLE page_refs (
  page_id    TEXT NOT NULL REFERENCES pages (id),
  target_id  TEXT NOT NULL REFERENCES pages (id),
  PRIMARY KEY (page_id, target_id),
  CHECK (page_id <> target_id)
);
CREATE INDEX page_refs_target ON page_refs (target_id);

CREATE TABLE page_links (
  page_id     TEXT NOT NULL REFERENCES pages (id),
  url         TEXT NOT NULL,                      -- http(s), normalised, ≤ 2048 chars
  rel         TEXT NOT NULL,                      -- issue, task, pr, …
  position    INTEGER NOT NULL,                   -- the author's order
  created_by  TEXT NOT NULL REFERENCES users (id),
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (page_id, url)
);
CREATE INDEX page_links_url ON page_links (url);
