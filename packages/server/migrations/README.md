# Migrations

Schema changes for SQLite and Postgres (AGENTS.md hard rule 10, DECISIONS D6). Contract files: change them only in a `contract` PR.

## Files

- `NNNN_<name>.sql`: portable SQL, runs on both engines.
- `NNNN_<name>.sqlite.sql` and `NNNN_<name>.pg.sql`: a dialect-specific pair. Both files must exist and create the same tables and columns. Use a pair only for what has no portable form (auto-increment sequences, full-text and vector indexes).

Migrations run in order of `NNNN`; within one number the portable file runs before the dialect file. A migration is never edited after it merges; fix forward with a new number.

## Postgres and Supabase (D29)

- Every table has row level security enabled with no policies (`0003_row_security.pg.sql`). A migration that adds a table also enables RLS on it; the test fails otherwise.
- Deployments run the migrations in a dedicated schema (`awiki` by default), never in a schema exposed by Supabase's Data API. Migration files are unqualified; the runner sets `search_path` on a direct or session-mode connection.

## Portable subset

- ids `TEXT`; timestamps and byte sizes `BIGINT` (ms since epoch, UTC; Postgres `INTEGER` is 32-bit); booleans `INTEGER` 0/1 with a `CHECK`; JSON as `TEXT`.
- Closed value sets as `CHECK (col IN (…))`, no enums; no arrays; no dialect-specific defaults or functions.
- Every primary-key column is declared `NOT NULL` (SQLite otherwise allows NULL in a non-`INTEGER` primary key).
- Partial indexes (`CREATE … INDEX … WHERE …`) and `ON CONFLICT … DO NOTHING` are fine on both.
- Postgres returns `BIGINT` as a string through node-postgres. The server's Postgres connection installs an int8 parser that returns a number (and throws above 2^53), so API integers are the same on both engines. The migration test does the same.

`packages/server/test/migrations.test.ts` applies every migration to SQLite, and to Postgres when `AWIKI_TEST_PG_URL` is set (CI does), and checks both engines end with the same tables, columns and nullability.
