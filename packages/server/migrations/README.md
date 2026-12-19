# Migrations

Schema changes for SQLite and Postgres (AGENTS.md hard rule 10, DECISIONS D6). Contract files: change them only in a `contract` PR.

## Files

- `NNNN_<name>.sql`: portable SQL, runs on both engines.
- `NNNN_<name>.sqlite.sql` and `NNNN_<name>.pg.sql`: a dialect-specific pair. Both files must exist and create the same tables and columns. Use a pair only for what has no portable form (auto-increment sequences, full-text and vector indexes).

Migrations run in order of `NNNN`; within one number the portable file runs before the dialect file. A migration is never edited after it merges; fix forward with a new number.

## Portable subset

- ids `TEXT`; timestamps and byte sizes `BIGINT` (ms since epoch, UTC; Postgres `INTEGER` is 32-bit); booleans `INTEGER` 0/1 with a `CHECK`; JSON as `TEXT`.
- Closed value sets as `CHECK (col IN (…))`, no enums; no arrays; no dialect-specific defaults or functions.
- Partial indexes (`CREATE … INDEX … WHERE …`) and `ON CONFLICT … DO NOTHING` are fine on both.

`packages/server/test/migrations.test.ts` applies every migration to SQLite, and to Postgres when `AWIKI_TEST_PG_URL` is set (CI does), and checks both engines end with the same tables and columns.
