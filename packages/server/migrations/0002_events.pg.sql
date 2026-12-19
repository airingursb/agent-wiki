-- 0002_events (Postgres): the event outbox (design §6.4, §15.1).
-- `seq` must grow monotonically and never be reused, because SSE streams resume
-- from it (Last-Event-ID). Keep in step with 0002_events.sqlite.sql.
--
-- Identity values are handed out in insert order but become visible in commit
-- order: if transaction A takes seq 1, B takes seq 2 and commits first, a
-- tailer that reads 2 and moves its cursor past it never sees 1. So every
-- transaction that writes events takes
--   SELECT pg_advisory_xact_lock(hashtext('awiki.events'))
-- immediately before inserting its first event row (as late as possible; the
-- lock is released at commit). Event commits are then serialised and seq order
-- equals commit order. The outbox writer owns this (§15.1); SQLite needs
-- nothing because it serialises writers.

CREATE TABLE events (
  seq         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id          TEXT NOT NULL UNIQUE,                   -- ev_…
  type        TEXT NOT NULL,                          -- page.published, …
  page_id     TEXT,
  actor_id    TEXT,
  payload     TEXT NOT NULL,                          -- JSON
  created_at  BIGINT NOT NULL
);
CREATE INDEX events_page ON events (page_id, seq);
