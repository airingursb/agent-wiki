-- 0002_events (SQLite): the event outbox (design §6.4, §15.1).
-- `seq` must grow monotonically and never be reused, because SSE streams resume
-- from it (Last-Event-ID). AUTOINCREMENT guarantees no reuse after deletes.
-- Keep in step with 0002_events.pg.sql.

CREATE TABLE events (
  seq         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,                   -- ev_…
  type        TEXT NOT NULL,                          -- page.published, …
  page_id     TEXT,
  actor_id    TEXT,
  payload     TEXT NOT NULL,                          -- JSON
  created_at  BIGINT NOT NULL
);
CREATE INDEX events_page ON events (page_id, seq);
