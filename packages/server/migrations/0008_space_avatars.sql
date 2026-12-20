-- 0008_space_avatars: a picture per team space (DECISIONS D35).
-- Like users.avatar_sha256 (0007): a content-addressed blob, NULL for none.
-- Personal spaces leave it NULL and show their owner's profile picture.
ALTER TABLE spaces ADD COLUMN avatar_sha256 TEXT REFERENCES blobs (sha256);
