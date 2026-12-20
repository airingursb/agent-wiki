-- 0005_folders (Postgres): row level security on the new tables (D29).
ALTER TABLE folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_items ENABLE ROW LEVEL SECURITY;
