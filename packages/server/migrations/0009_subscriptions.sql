-- 0009_subscriptions: people following a page they don't own (§15.2, D37).
-- A subscriber's `GET /events` stream gets that page's events, filtered by
-- canRead at delivery. Owners never need a row: their pages are always theirs.
-- No per-type filter column: streams filter with `?types=`.
CREATE TABLE subscriptions (
  user_id     TEXT NOT NULL REFERENCES users (id),
  page_id     TEXT NOT NULL REFERENCES pages (id),
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (user_id, page_id)
);
CREATE INDEX subscriptions_page ON subscriptions (page_id);
