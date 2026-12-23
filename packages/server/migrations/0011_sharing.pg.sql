-- 0011_sharing (Postgres): row level security on the new tables (D29).
ALTER TABLE share_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE access_requests ENABLE ROW LEVEL SECURITY;
