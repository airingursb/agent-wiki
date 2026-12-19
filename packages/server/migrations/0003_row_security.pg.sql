-- 0003_row_security (Postgres): deny-by-default for every table (DECISIONS D29).
--
-- On Supabase, tables in an exposed schema (by default `public`) are reachable
-- through the Data API with the project's anon key. awiki tables hold password
-- and token hashes and must never be reachable that way. Deployments should put
-- them in their own unexposed schema (D29); this is the second wall: RLS on,
-- no policies, so roles other than the owner see no rows.
--
-- The awiki server connects as the role that ran the migrations (the table
-- owner), which RLS does not restrict, so access is still decided only by
-- core/permissions.ts (hard rule 6). Plain Postgres behaves the same.
--
-- Every later migration that creates a table must enable RLS on it too;
-- packages/server/test/migrations.test.ts fails otherwise.

ALTER TABLE blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE spaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE cli_logins ENABLE ROW LEVEL SECURITY;
ALTER TABLE space_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE renditions ENABLE ROW LEVEL SECURITY;
ALTER TABLE grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
