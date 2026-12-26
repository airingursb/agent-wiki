# 18. Operations

## 18.1 Running

```bash
npx awiki server --data ./awiki-data --bootstrap-admin alice     # SQLite + disk, prints a one-time password
docker run -p 7420:7420 -p 7421:7421 -v awiki:/data ghcr.io/airingursb/agent-wiki
```

The server is the `awiki` package itself (`awiki server`), so one install gives both CLI and server. On npm, `awiki` carries the builds of `core`, `server` and `reader` inside its tarball (`scripts/pack-cli.mjs`; the `@awiki` npm scope is not ours, so those packages are never published). The image (`Dockerfile`, published to `ghcr.io/airingursb/agent-wiki` as `main` from the main branch and as `X.Y.Z`, `X.Y` and `latest` from release tags, for amd64 and arm64) runs `awiki server` as the `node` user with `AWIKI_DATA=/data` and `AWIKI_HOST=0.0.0.0`, and has a healthcheck on `/api/v1/ready`; every setting below is passed as an `AWIKI_*` variable. The image has no Chromium (about 400 MB with fonts); `docker build --build-arg CHROMIUM=1` makes one that has it, for PDFs, covers and the text of apps. Its sandbox needs user namespaces, which Docker's default profile refuses: run it with a seccomp profile that allows them, or set `AWIKI_CHROMIUM_SANDBOX=off` (§14.7). `scripts/docker-smoke.sh <image>` checks an image end to end, and `pnpm smoke:cli` the npm tarball. Cutting a release: [docs/deploy/releasing.md](../deploy/releasing.md).

## 18.2 Configuration

Precedence: flags > env > config file (`--config awiki.toml`) > defaults. The file is a TOML subset: `[tables]`, strings, integers and booleans (`packages/server/src/start/toml.ts`); unknown keys warn, keys listed below that this release doesn't read yet are accepted. Blobs go to `disk:` or any S3-compatible bucket (`s3://…`, Supabase Storage included).

| Key / env | Default | Meaning |
| --- | --- | --- |
| `data_dir` / `AWIKI_DATA` | `./awiki-data` | SQLite file, blobs, secrets |
| `public_url` / `AWIKI_PUBLIC_URL` | `http://localhost:7420` | App origin |
| `content_url` / `AWIKI_CONTENT_URL` | `http://127.0.0.1:7421` | Content origin; must be another site in production (startup check warns) |
| `database_url` / `AWIKI_DATABASE_URL` | SQLite in `data_dir` | `postgres://…` for Postgres |
| `database_direct_url` / `AWIKI_DATABASE_DIRECT_URL` | `database_url` | Direct or session-mode connection for migrations (D29) |
| `database_schema` / `AWIKI_DATABASE_SCHEMA` | `awiki` | Postgres schema for the awiki tables (D29) |
| `AWIKI_DATABASE_CA` (env only) | none | PEM of the CA that signs the database's certificate (Supabase: Database settings → SSL). When set, TLS is required and verified against it, and `ssl*` parameters in the URLs are ignored. Step-by-step Supabase setup: `docs/deploy/supabase.md` |
| `port`, `content_port` / `AWIKI_PORT`, `AWIKI_CONTENT_PORT` (`--port`, `--content-port`) | the URLs' explicit ports, else 7420 and 7421 | Where the two origins listen; behind a proxy the URLs carry no port. Set both to the same port on hosts that route one port (Fly.io, Render, Cloud Run): requests are then routed by `Host`, so `public_url` and `content_url` must have different host names |
| `host` / `AWIKI_HOST` | `127.0.0.1` | Interface to bind; `0.0.0.0` in containers |
| `trust_proxy` / `AWIKI_TRUST_PROXY` | `0` | Number of reverse proxies in front of the server that append to `X-Forwarded-For`. `0` uses the socket address and ignores the header (a client can write anything there); behind N proxies the client is the Nth entry from the right. Used for the unlock rate limit, and, more strictly, for the `/metrics` private-network rule (§18.6): with `0`, a request carrying `X-Forwarded-For`, `Forwarded` or `X-Real-IP` never counts as private (a proxy this setting doesn't declare would make every client look private); with N, the header must hold at least N entries and the socket peer must itself be private, with no fallback to the socket or the leftmost entry |
| `job_shutdown_ms` / `AWIKI_JOB_SHUTDOWN_MS` | `8000` | How long shutdown waits for running jobs before aborting them and handing them back to the queue (§4.5). The platform's stop timeout must be longer, or the process is killed first and its jobs wait out their 5-minute lease: Docker `docker stop -t` / Compose `stop_grace_period` (default 10 s), Fly.io `kill_timeout` (default 5 s, so set it, see `docs/deploy/fly.toml.example`), Kubernetes `terminationGracePeriodSeconds` (default 30 s) |
| `bootstrap_admin` / `AWIKI_BOOTSTRAP_ADMIN` (`--bootstrap-admin`) | none | Handle of an admin created on first start; the one-time password is printed once. Later starts leave an existing handle alone |
| `AWIKI_PASS_KEY` (env only) | `<data_dir>/secrets/pass.key` (created `0600` on first start) | 32-byte key for content passes and unlock tokens (§8.3), base64 or hex; set it when several instances serve one database |
| `blobs` / `AWIKI_BLOBS` (`--blobs`) | `disk:<data_dir>/blobs` | or `s3://bucket/prefix?endpoint=…&region=…` (path-style; the endpoint may carry a base path, e.g. Supabase's `https://<ref>.supabase.co/storage/v1/s3`). Credentials only from `AWIKI_S3_ACCESS_KEY_ID` / `AWIKI_S3_SECRET_ACCESS_KEY` (or `AWS_*`, plus `AWS_SESSION_TOKEN`); keep the bucket private |
| `embeddings` / `AWIKI_EMBEDDINGS` | `none` | `openai-compatible:<base url>:<model>` turns on semantic search (§13.3, D41). **Page text, private pages included, and search queries are then sent to that server**; use one you run yourself, or one you trust with all of it |
| `embeddings_dims`, `embeddings_min` / `AWIKI_EMBEDDINGS_DIMS`, `AWIKI_EMBEDDINGS_MIN` | `512`, `0.3` | Vector length to ask for (`0`: the model's own), and the least similarity that counts as a match |
| `AWIKI_EMBEDDINGS_KEY` (env only) | none | API key for the embeddings server |
| `chromium` / `AWIKI_CHROMIUM` | auto-detect | path, or `off`; PDFs, covers and the text of apps (§14.7) |
| `chromium_sandbox` / `AWIKI_CHROMIUM_SANDBOX` | `on` | `off` where the container forbids it (§14.7) |
| `content.external` | `https` | `https` or `none` (§16.2) |
| `signup` | `invite` | `open`, `invite`, `oidc-only` |
| `limits.*` | see D18 | body size, uploads, quotas, rate limits |

## 18.3 Backups

- SQLite: online backup via `awiki server backup <out.sqlite>` (uses the SQLite backup API) plus a copy of `blobs/`; or Litestream.
- Postgres: the operator's usual `pg_dump`/PITR, plus bucket versioning on S3.
- Blobs are content-addressed and immutable, so incremental copies (`rsync`, `rclone`) are safe at any time.
- Restore check: `awiki server verify` re-hashes a sample of blobs and checks that every blob a version body, a rendition, an app file, an asset, a PDF or a cover names exists (v0.5; §18.3).

Usage (#151). Both commands read the same settings as `awiki server` (`--data`, `--database-url`, `--blobs`, `--config`, `AWIKI_*`, §18.2) and talk to the database and blob store directly.

```sh
# SQLite: online backup, safe while the server runs. Refuses to overwrite <out>.
cd /srv && awiki server backup ./backups/awiki-2026-12-25.sqlite --data ./awiki-data
# It does not copy blobs; it prints the command (absolute, quoted paths), e.g.:
rsync -a '/srv/awiki-data/blobs/' '/srv/backups/awiki-2026-12-25-blobs/'
```

- Copy blobs **after** the database backup: a blob is written before the row that names it (I3, §6.6), so every blob the backup refers to is already on disk when the copy starts.
- The copy is taken in one backup step, so writes to a busy server can't keep restarting it. It is written to a temporary file created `0600` (it holds password and token hashes and private pages), checked with `quick_check`, and hard-linked into place, so an existing `<out>` is never replaced (`invalid_argument`, `reason: "exists"`); file systems without hard links fall back to check-then-rename. The directory of `<out>` must exist (`invalid_argument`, `reason: "parent_missing"`). The printed copy commands single-quote every argument.
- On Postgres, `awiki server backup` refuses (`invalid_argument`, `details.reason: "postgres"`) and points at `pg_dump`/PITR.

```sh
# Restore check: put the backup at <dir>/awiki.sqlite, point --blobs at the copy.
awiki server verify --data ./restored --blobs disk:./backups/awiki-2026-12-25-blobs
awiki server verify --database-url "$DATABASE_URL" --blobs "s3://bucket/blobs?endpoint=…" --sample 1000
```

- `verify` runs `PRAGMA quick_check` on a SQLite file, checks every distinct blob that a version body (`versions.body_sha256`) or a rendition (`renditions.markdown_sha256`, `data_sha256`) names with the store's `has`, then reads back and re-hashes a random sample of the present blobs (`--sample <n>`, default 100; `0` only checks existence). The hashes are read as one deduplicated, keyset-paged list over all those columns, so a blob used by a body and a rendition is checked once, and the sample is drawn from all of them. Files of apps (`version_files.sha256`), assets that aren't deleted (`assets.sha256`, #169) and PDFs and covers (`version_exports.sha256`) are in the same list, so they are checked for existence and can be drawn for re-hashing like the rest. A deleted asset's blob is not checked. Avatars are not checked; neither are `blob_uploads` (per-user upload records kept 7 days, which grant access and hold no content of their own). It never writes and does not run migrations.
- Each missing or corrupt blob (and each `quick_check` problem) is printed with its kinds (`body`, `app_file`, `rendition`, `asset`, `export`) and what uses it: versions whose body it is, app versions that have the file, renditions whose Markdown or data it is (page id, number, version id, part), assets (asset id, page id; the page id is null for an asset on no page) and PDFs and covers (page id, number, version id, kind). Stderr gets the error object `verify_failed` ("verify found N missing and M corrupt blobs", N and M counting distinct blobs of every kind, `details: { missing_blobs, corrupt_blobs, quick_check_problems }`, the last `null` on Postgres) and the exit code is 9 (docs/errors.md, #158). A clean run exits 0. `--json` prints `{ ok, versions, renditions, assets, blobs, rehashed, database, blob_store, quick_check, problems[] }` on stdout either way, each problem `{ sha256, problem, kinds, versions[], app_versions[], renditions[], assets[], exports[] }`. `versions` in a problem lists only body uses (as before #169); `kinds`, `renditions` and the top-level `renditions` count were added in #169.
- A database `verify` can't use falls in one of three kinds (#154):
  - **Not an awiki database** — the file is not SQLite (`SQLITE_NOTADB`), or the SQLite file or Postgres schema has no `versions` table: `invalid_argument` (exit 2), `details: { field: "data", reason: "not_a_database" | "no_versions_table" }`. The `--data` / `--database-url` given is wrong; point it at the restored database.
  - **Damaged** — it is an awiki SQLite file but `SQLITE_CORRUPT` or a failing `quick_check` stops the read (on Postgres, `XX001`/`XX002`): `verify_failed` (exit 9, not retryable), the same kind as a missing blob; it is a verdict on the backup. `details.missing_blobs` and `corrupt_blobs` are `null` (no blob was checked); `quick_check_problems` is the number of `quick_check` lines when it finished, else `null`. (A failing `quick_check` that still lets the versions be read is reported in `quick_check` with the rest of the report.)
  - **Can't be opened now** — no permission, locked or busy, I/O error, Postgres not reachable (`SQLITE_CANTOPEN`, `SQLITE_PERM`, `SQLITE_BUSY`/`LOCKED`, `EACCES`, connection errors, …): `unavailable` (exit 7, retryable), `details: { dependency: "sqlite" | "postgres" }`; nothing was verified. Errors not recognised as one of the first two kinds land here.
- A blob bucket that can't be reached is also `unavailable` (`dependency: "s3"`); the bucket is listed first, so a wrong bucket name is `unavailable` rather than "every blob missing".

## 18.4 Retention and cleanup

| Data | Kept |
| --- | --- |
| Versions, renditions, PDFs, covers, assets, blobs | Forever, unless their page is purged: a purged page's versions, renditions, PDFs, covers and assets are deleted with it (an asset another page still shows goes back to its owner). Blobs stay until GC of unreferenced blobs (later) |
| Soft-deleted pages | 30 days, then purged (rows; blobs stay until GC) |
| Idempotency keys | 7 days (D4) |
| App file uploads (who sent which file) | 7 days; a file no page has by then must be sent again (blobs stay until GC) |
| Passes | Not stored (stateless) |
| Handoffs | Finished ones 90 days; a purged page's handoffs are deleted with it |
| Events | 90 days (webhook cursors must not fall behind; deliveries older than that are dropped and logged) |
| Sessions | until expiry (then deleted) |
| Jobs | `done` 7 days, `failed` 30 days after their last update |

The hourly `cleanup` job (§4.5, `packages/server/src/jobs/cleanup.ts`) applies this table. Each hour has its own job key (`cleanup:2026-12-25T10`, UTC), since a `done` key is never run again; every instance schedules the current hour and the unique key makes that harmless. It runs idempotency keys, handoffs, events, sessions and jobs first and soft-deleted pages last, each in short batches, one transaction per batch. An abort (timeout, lost lease, shutdown) is checked before each batch and again before it commits, so the batch in flight rolls back. A handoff's 90 days count from its last update when `done` or `failed`, and from `expires_at` when expired (whether or not it has been marked `expired`). Events are taken oldest first by `seq` (`created_at` has no index), so an event behind a newer one waits for it; dropped events are logged as soon as that step ends.

Purging a page deletes the rows that name the page, its versions or its comments (versions, renditions, comments, reactions, handoffs, grants, subscriptions, folder items, aliases, search rows, links to it); blobs stay. Events about a purged page are not deleted with it; they keep their own 90 days. Pages are picked inside the batch's transaction, on Postgres with `FOR UPDATE SKIP LOCKED`, so a restore that is in flight wins and one that comes after waits for the purge. If a batch fails, its pages are retried one by one; a page that still fails is skipped for the rest of the run and logged with a count and an error code only (never its id or title), so one page that can't be deleted never blocks the others.

## 18.5 Migrations and upgrades

`awiki server` applies pending migrations at startup with a lock. Applied files are recorded in `awiki_migrations`; each migration commits together with its record. SQLite takes the write lock per migration (`BEGIN IMMEDIATE`) and re-checks; Postgres holds a session advisory lock for the whole run, on the direct connection (D29), with `search_path` set to the awiki schema (`packages/server/src/db/migrate.ts`). Migrations are forward-only and never edited after merging (AGENTS.md hard rule 10). A release that needs a slow backfill ships it as a job, not a migration.

## 18.6 Observability

- Structured JSON logs (one line per request: request id, actor id, route, status, ms).
- `GET /metrics` (Prometheus text, admin token or private network): request counts and latency by route, job queue depth, SSE connections, blob store errors. "Private network" depends on `trust_proxy` being right (§18.2), so a reverse proxy facing the internet should block `/metrics` itself and the scraper should reach the server directly, or send an admin token.
- Read stats (v0.5): `page_reads (page_id, day, readers, reads)` aggregated hourly from access logs, for "N readers" lines and related pages; per-user read records kept 30 days.
