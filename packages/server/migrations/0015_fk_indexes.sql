-- 0015_fk_indexes: indexes on foreign-key columns that had none (#162).
--
-- Purging a page (§18.4) deletes its comments, handoffs, search rows, vectors
-- and versions. Each deleted row makes both engines look up the rows that
-- refer to it; without an index on the referring column that is a scan of the
-- whole table per row. None of these columns leads an
-- existing index (`comments_page`, `comments_roots` and the `UNIQUE (page_id,
-- ordinal)` of `search_chunks` start with `page_id`; the `handoffs_*` indexes
-- with the target, requester or thread).
--
-- Plain indexes, portable to both engines; Postgres creates them in the awiki
-- schema through the runner's `search_path` (D29).
CREATE INDEX comments_parent ON comments (parent_id);
CREATE INDEX comments_anchor_version ON comments (anchor_version_id);
CREATE INDEX handoffs_page ON handoffs (page_id);
CREATE INDEX handoffs_result_version ON handoffs (result_version_id);
CREATE INDEX search_chunks_version ON search_chunks (version_id);
CREATE INDEX search_pages_version ON search_pages (version_id);
CREATE INDEX page_vectors_version ON page_vectors (version_id);
