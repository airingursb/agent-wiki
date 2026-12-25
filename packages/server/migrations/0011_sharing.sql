-- 0011_sharing: share links and access requests (design §6, §12.10, D38).
--
-- A share link is a secret URL (`<public_url>/share#<secret>`) that turns into a
-- per-page grant for whoever redeems it while signed in. Only the secret's
-- sha256 is stored. `uses` counts redemptions that created or raised a grant;
-- the redeem route increments it with a compare-and-set on `uses < max_uses`.
--
-- An access request asks a page's managers for `read` or `edit`. Approval
-- creates or raises a grant (`decided_scope`, which may differ from what was
-- asked). Requests are only stored for pages that exist and aren't deleted; the
-- route answers the same way either way (D38). `access_requests_open` keeps at
-- most one pending request per (page, requester).

CREATE TABLE share_links (
  id           TEXT NOT NULL PRIMARY KEY,                 -- sl_…
  page_id      TEXT NOT NULL REFERENCES pages (id),
  secret_hash  TEXT NOT NULL UNIQUE,                      -- sha256 of the secret in the link
  scope        TEXT NOT NULL CHECK (scope IN ('read', 'edit')),
  max_uses     INTEGER NOT NULL CHECK (max_uses BETWEEN 1 AND 100),
  uses         INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0 AND uses <= max_uses),
  note         TEXT,                                      -- who it is for; managers only, ≤ 200 chars
  created_by   TEXT NOT NULL REFERENCES users (id),
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT NOT NULL,
  last_used_at BIGINT,
  revoked_at   BIGINT
);
CREATE INDEX share_links_page ON share_links (page_id, created_at);

CREATE TABLE access_requests (
  id             TEXT NOT NULL PRIMARY KEY,               -- ar_…
  page_id        TEXT NOT NULL REFERENCES pages (id),
  requester_id   TEXT NOT NULL REFERENCES users (id),
  scope          TEXT NOT NULL CHECK (scope IN ('read', 'edit')),
  message        TEXT,                                    -- the requester's, ≤ 500 chars; untrusted
  state          TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'withdrawn')),
  decided_scope  TEXT CHECK (decided_scope IN ('read', 'edit')),
  decided_by     TEXT REFERENCES users (id),
  decided_at     BIGINT,
  created_at     BIGINT NOT NULL,
  CHECK ((state = 'approved') = (decided_scope IS NOT NULL)),
  CHECK ((state IN ('approved', 'rejected')) = (decided_by IS NOT NULL))
);
CREATE UNIQUE INDEX access_requests_open ON access_requests (page_id, requester_id) WHERE state = 'pending';
CREATE INDEX access_requests_page ON access_requests (page_id, state, created_at);
CREATE INDEX access_requests_requester ON access_requests (requester_id, created_at);
