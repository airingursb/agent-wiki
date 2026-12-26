-- 0016_assets: uploaded images, video and files (design §6, §14.1, D44).
--
-- An asset's bytes are a blob; the row says who uploaded it, which page it
-- belongs to (read access follows that page; NULL: only its owner) and which
-- space it counts against. `mime` comes from the bytes, never from the client.
--
-- `version_assets` records which assets a version shows, written when it is
-- published and only for assets its author could read then. The content origin
-- serves an asset to a version's readers exactly when that row exists.

CREATE TABLE assets (
  id          TEXT NOT NULL PRIMARY KEY,                  -- ast_…
  sha256      TEXT NOT NULL REFERENCES blobs (sha256),
  size        BIGINT NOT NULL,
  mime        TEXT NOT NULL,
  filename    TEXT,                                       -- as uploaded, base name only, ≤ 200 chars
  alt         TEXT,                                       -- ≤ 500 chars
  owner_id    TEXT NOT NULL REFERENCES users (id),
  space_id    TEXT NOT NULL REFERENCES spaces (id),       -- whose quota it uses
  page_id     TEXT REFERENCES pages (id),
  created_at  BIGINT NOT NULL,
  deleted_at  BIGINT
);
CREATE INDEX assets_page ON assets (page_id, created_at);
CREATE INDEX assets_owner ON assets (owner_id, created_at);
CREATE INDEX assets_space ON assets (space_id);
CREATE INDEX assets_sha256 ON assets (sha256);

CREATE TABLE version_assets (
  version_id  TEXT NOT NULL REFERENCES versions (id),
  asset_id    TEXT NOT NULL REFERENCES assets (id),
  PRIMARY KEY (version_id, asset_id)
);
CREATE INDEX version_assets_asset ON version_assets (asset_id);
