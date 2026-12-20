-- 0007_avatars: a profile picture per user (DECISIONS D33).
-- The image is a blob like any page body (content-addressed, stored once);
-- NULL means the reader draws initials instead.
ALTER TABLE users ADD COLUMN avatar_sha256 TEXT REFERENCES blobs (sha256);
