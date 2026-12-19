# v0.1 acceptance: where each item lives

The 16 items of design §21.5, with the routes, tables and modules each one exercises. Use it to check coverage when writing the contract files and tests.

| # | Checks | Routes | Tables | Modules |
| --- | --- | --- | --- | --- |
| 1 | Server starts clean; ready | `GET /health`, `GET /ready` | all (migration 0001) | `server/main`, migrations runner, `blobs` |
| 2 | CLI login through the browser; `whoami` | `POST /auth/cli/start`, `POST /auth/cli/poll`, `POST /auth/login`, `GET /me` | `users`, `sessions`, `tokens` | `server/auth`, `cli/login` |
| 3 | Publish → URL → reader with TOC | `POST /pages`, `GET /p/:id`, `POST /pages/:id/passes`, content origin `/c/:pass/index.html` | `pages`, `versions`, `blobs`, `events`, `jobs` | `server/publish`, `server/content`, `reader` shell + bridge |
| 4 | Unchanged republish | `POST /pages/:id/versions` → `unchanged: true` | `versions` (no new row) | `server/publish` §7.7 |
| 5 | v2 with base v1 and provenance | `POST /pages/:id/versions` | `versions.base_version_id`, `versions.provenance` | `cli/provenance`, `cli/bindings` |
| 6 | Stale base → exit 6 + `next`; pull merges; `--force` marked | `POST /pages/:id/versions` (409), `GET /pages/:id/content` | `versions.forced` | `core/errors`, `core/diff3`, `cli/pull` |
| 7 | 20 concurrent publishes | `POST /pages/:id/versions` | `pages.live_number` CAS | `server/publish` §7.3 |
| 8 | Private → grant read → grant edit | `GET /pages/:id`, `PUT /pages/:id/grants/:user`, `POST /pages/:id/versions` | `grants` | `core/permissions` |
| 9 | internal / public / password | `GET /pages/:id`, `POST /pages/:id/unlock` | `pages.visibility`, `pages.password_hash` | `core/permissions`, `server/auth` (unlock cookie) |
| 10 | Lists never leak | `GET /pages`, `GET /resolve` | `pages`, `grants`, `space_members` | `core/permissions.readableWhere` + property test |
| 11 | Hostile page contained | `/c/:pass/*` | — | `server/content` headers, iframe sandbox, Playwright test |
| 12 | `read` with section, data, checks, untrusted wrap | `GET /pages/:id/rendition` | `renditions`, `jobs` | `core/rendition`, `core/untrusted` |
| 13 | `diff` text and rendered | `GET /pages/:id/diff` | `versions`, `renditions` | `core/diff3` |
| 14 | Rename keeps address; delete/restore | `PATCH /pages/:id`, `DELETE /pages/:id`, `POST /pages/:id/restore`, `GET /resolve` | `page_aliases`, `pages.deleted_at` | `server/pages` |
| 15 | CLI parity, error coverage, `--json` | all write routes | — | `server/test/fixtures/write-routes-cli.txt`, error coverage test |
| 16 | CI on SQLite; migration on Postgres | — | all | CI workflow with a Postgres service |
