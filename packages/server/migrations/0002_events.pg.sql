-- 0002_events (Postgres): the event outbox (design §6.4, §15.1).
-- `seq` must grow monotonically and never be reused, because SSE streams resume
-- from it (Last-Event-ID). Keep in step with 0002_events.sqlite.sql.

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
