-- 0016_assets (Postgres): row level security on the new tables (D29).
ALTER TABLE assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE version_assets ENABLE ROW LEVEL SECURITY;
