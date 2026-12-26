-- 0017_apps: web app pages (design §14.4, D45).
--
-- An app version's body is its manifest: path → sha256, size, type. The files
-- are blobs. `version_files` records which blobs a version's manifest names,
-- each once, so that quotas, `awiki server verify` and "which of these does
-- the page already have?" don't have to read manifests.
--
-- `blob_uploads` records who uploaded which file, for 7 days: files are sent
-- ahead of the publish that names them. A hash alone never gives anyone a file: only its uploader, and editors
-- of a page that already has it, may name it in a manifest.

CREATE TABLE version_files (
  version_id  TEXT NOT NULL REFERENCES versions (id),
  sha256      TEXT NOT NULL REFERENCES blobs (sha256),
  PRIMARY KEY (version_id, sha256)
);
CREATE INDEX version_files_sha256 ON version_files (sha256);

CREATE TABLE blob_uploads (
  user_id     TEXT NOT NULL REFERENCES users (id),
  sha256      TEXT NOT NULL REFERENCES blobs (sha256),
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (user_id, sha256)
);
CREATE INDEX blob_uploads_created ON blob_uploads (created_at);
