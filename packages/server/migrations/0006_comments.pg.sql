-- 0006_comments (Postgres): row level security on the new tables (D29).
ALTER TABLE comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE reactions ENABLE ROW LEVEL SECURITY;
