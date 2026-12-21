-- 0010_handoffs: asking an agent to act on a comment thread (design §11.5, D21, D36).
--
-- `state` records what last happened. Expiry is computed when a handoff is read
-- (core/handoffs.ts `effectiveState`): a claim whose `lease_until` has passed is
-- pending again, and an unfinished handoff past `expires_at` is expired. Nothing
-- rewrites rows on a timer, so `expired` is stored only when a new handoff for
-- the same thread replaces a lapsed one.
--
-- `handoffs_open` keeps at most one unfinished handoff per thread. The target is
-- the live version's author when the handoff was made; `target_session` is that
-- version's `provenance.agent.session`, which claims first for 2 minutes (D21).

CREATE TABLE handoffs (
  id                 TEXT NOT NULL PRIMARY KEY,                 -- ho_…
  page_id            TEXT NOT NULL REFERENCES pages (id),
  thread_id          TEXT NOT NULL REFERENCES comments (id),    -- the thread's root
  requested_by       TEXT NOT NULL REFERENCES users (id),
  target_user_id     TEXT NOT NULL REFERENCES users (id),
  target_session     TEXT,                                      -- ≤ 200 chars
  state              TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'working', 'done', 'failed', 'expired')),
  note               TEXT,                                      -- the requester's, ≤ 500 chars
  agent_note         TEXT,                                      -- the agent's last working/done/failed note, ≤ 500 chars
  claimed_by_token   TEXT REFERENCES tokens (id),               -- NULL when claimed from a browser session
  claimed_session    TEXT,                                      -- the watcher's agent session, ≤ 200 chars
  lease_until        BIGINT,                                    -- end of the claim; NULL when unclaimed
  result_version_id  TEXT REFERENCES versions (id),             -- `done --version`
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  expires_at         BIGINT NOT NULL                            -- created_at + 7 days
);
CREATE INDEX handoffs_target ON handoffs (target_user_id, state, created_at);
CREATE INDEX handoffs_requested ON handoffs (requested_by, created_at);
CREATE INDEX handoffs_thread ON handoffs (thread_id, created_at);
CREATE UNIQUE INDEX handoffs_open ON handoffs (thread_id) WHERE state IN ('pending', 'claimed', 'working');
