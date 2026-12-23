-- 0013_notifications: how far a person has read their notifications (§15.4, D40).
--
-- Notifications themselves aren't stored: they are worked out from the outbox
-- and from grants when someone looks, so they always follow what the person can
-- read now. This is the time up to which they have seen them. Everything from
-- before this migration counts as seen.
ALTER TABLE users ADD COLUMN notifications_read_at BIGINT;
UPDATE users SET notifications_read_at = (SELECT max(created_at) FROM events);
