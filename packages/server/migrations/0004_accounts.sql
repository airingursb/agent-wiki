-- 0004_accounts: invites and session activity (design §12.7, DECISIONS D30).
--
-- Sign-up is by invite (§18.2 `signup = invite`). An admin creates an invite;
-- the link carries a random secret, stored here only as its sha256, like
-- sessions and tokens. An invite works once, until it expires or is revoked.

CREATE TABLE invites (
  id           TEXT NOT NULL PRIMARY KEY,               -- inv_…
  secret_hash  TEXT NOT NULL UNIQUE,                    -- sha256 of the code in the link
  role         TEXT NOT NULL CHECK (role IN ('admin', 'member', 'visitor')),
  note         TEXT,                                    -- who it is for; shown to admins only, ≤ 200 chars
  created_by   TEXT NOT NULL REFERENCES users (id),
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  used_by      TEXT REFERENCES users (id),
  used_at      BIGINT,
  revoked_at   BIGINT
);
CREATE INDEX invites_created ON invites (created_at, id);

-- When the session last made a request, for "Signed-in browsers" (§12.7).
-- Updated at most once a minute per session; NULL until then.
ALTER TABLE sessions ADD COLUMN last_seen_at BIGINT;
