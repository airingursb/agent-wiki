-- 0018_exports: PDFs and covers of versions (design §14.5, §14.6, D47).
--
-- Files made from a version by a headless browser (or, for a cover, named by
-- the page itself), one row per version and kind. A version never changes, so
-- neither does its export: the row is a cache that is never invalidated.

CREATE TABLE version_exports (
  version_id  TEXT NOT NULL REFERENCES versions (id),
  kind        TEXT NOT NULL,                              -- cover | pdf:a4 | pdf:a4:landscape | …
  sha256      TEXT NOT NULL REFERENCES blobs (sha256),
  size        BIGINT NOT NULL,
  mime        TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (version_id, kind)
);
