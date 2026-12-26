-- 0017_apps (Postgres): row level security on the new tables (D29).
ALTER TABLE version_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE blob_uploads ENABLE ROW LEVEL SECURITY;
