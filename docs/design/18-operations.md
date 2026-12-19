# 18. Operations

## 18.1 Running

```bash
npx awiki server --data ./awiki-data --bootstrap-admin alice     # SQLite + disk, prints a one-time password
docker run -p 7420:7420 -p 7421:7421 -v awiki:/data ghcr.io/airingursb/agent-wiki
```

The server is the `awiki` package itself (`awiki server`), so one install gives both CLI and server. The Docker image adds Chromium.

## 18.2 Configuration

Precedence: flags > env > config file (`--config awiki.toml`) > defaults.

| Key / env | Default | Meaning |
| --- | --- | --- |
| `data_dir` / `AWIKI_DATA` | `./awiki-data` | SQLite file, blobs, secrets |
| `public_url` / `AWIKI_PUBLIC_URL` | `http://localhost:7420` | App origin |
| `content_url` / `AWIKI_CONTENT_URL` | `http://127.0.0.1:7421` | Content origin; must be another site in production (startup check warns) |
| `database_url` / `AWIKI_DATABASE_URL` | SQLite in `data_dir` | `postgres://…` for Postgres |
| `blobs` / `AWIKI_BLOBS` | `disk:<data_dir>/blobs` | or `s3://bucket/prefix?endpoint=…&region=…` |
| `embeddings` / `AWIKI_EMBEDDINGS` | `none` | §13.2 |
| `chromium` / `AWIKI_CHROMIUM` | auto-detect | path, or `off` |
| `content.external` | `https` | `https` or `none` (§16.2) |
| `signup` | `invite` | `open`, `invite`, `oidc-only` |
| `limits.*` | see D18 | body size, uploads, quotas, rate limits |

## 18.3 Backups

- SQLite: online backup via `awiki server backup <out.sqlite>` (uses the SQLite backup API) plus a copy of `blobs/`; or Litestream.
- Postgres: the operator's usual `pg_dump`/PITR, plus bucket versioning on S3.
- Blobs are content-addressed and immutable, so incremental copies (`rsync`, `rclone`) are safe at any time.
- Restore check: `awiki server verify` re-hashes a sample of blobs and checks every `versions.body_sha256` exists (v0.5).

## 18.4 Retention and cleanup

| Data | Kept |
| --- | --- |
| Versions, renditions, blobs | Forever (GC of unreferenced blobs is later) |
| Soft-deleted pages | 30 days, then purged (rows; blobs stay until GC) |
| Idempotency keys | 7 days (D4) |
| Passes | Not stored (stateless) |
| Handoffs | Finished ones 90 days |
| Events | 90 days (webhook cursors must not fall behind; deliveries older than that are dropped and logged) |
| Sessions | until expiry |

## 18.5 Migrations and upgrades

`awiki server` applies pending migrations at startup with a lock. Applied files are recorded in `awiki_migrations`; each migration commits together with its record. SQLite takes the write lock per migration (`BEGIN IMMEDIATE`) and re-checks; Postgres holds a session advisory lock for the whole run, on the direct connection (D29), with `search_path` set to the awiki schema (`packages/server/src/db/migrate.ts`). Migrations are forward-only and never edited after merging (AGENTS.md hard rule 10). A release that needs a slow backfill ships it as a job, not a migration.

## 18.6 Observability

- Structured JSON logs (one line per request: request id, actor id, route, status, ms).
- `GET /metrics` (Prometheus text, admin token or private network): request counts and latency by route, job queue depth, SSE connections, blob store errors.
- Read stats (v0.5): `page_reads (page_id, day, readers, reads)` aggregated hourly from access logs, for "N readers" lines and related pages; per-user read records kept 30 days.
