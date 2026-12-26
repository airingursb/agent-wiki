# 4. Architecture

## 4.1 Components

```mermaid
flowchart LR
  subgraph Client side
    CLI[awiki CLI]
    MCP[awiki mcp]
    SK[agent skills]
    BR[Browser: reader shell]
    IF[Sandboxed iframe: page content]
    RV[awiki review: local review server]
  end
  subgraph Server process
    API[API /api/v1]
    SH[Reader shell routes /p/:id]
    CO[Content origin /c/:pass/…]
    EV[Events: SSE + webhooks]
    JB[Job queue]
  end
  DB[(Metadata DB<br/>SQLite or Postgres<br/>+ FTS + vectors)]
  BL[(Blob store<br/>disk or S3)]
  HC[Headless Chromium<br/>optional]

  CLI --> API
  MCP --> API
  SK -. teaches .-> CLI
  BR --> SH
  BR --> API
  BR --> IF
  IF --> CO
  API --> DB
  API --> BL
  CO --> BL
  JB --> DB
  JB --> BL
  JB --> HC
  EV --> BR
  EV --> CLI
```

| Component | Package | Responsibility |
| --- | --- | --- |
| `core` | `packages/core` | Ids, selectors, errors, permission predicates, rendition, untrusted wrapper, API types and client. No I/O, runs in Node and browsers. |
| API | `packages/server` | REST JSON under `/api/v1` (§9). Auth, permission checks, writes, reads. |
| Reader shell | `packages/server` + `packages/reader` | `/p/:id` page: top bar, TOC, comments, presence; embeds content in an iframe (§8). |
| Content origin | `packages/server` | Serves page bodies and assets on a separate origin, gated by short-lived passes (§8.3). |
| Events | `packages/server` | Outbox → SSE streams for browsers and `awiki watch`; webhooks (§15). |
| Jobs | `packages/server` | Rendition, indexing, embeddings, cover screenshots, PDF export, cleanup (§4.5). |
| CLI | `packages/cli` | The `awiki` binary; thin over the `core` client (§10). |
| MCP | `packages/mcp` | Same operations as MCP tools (§17.3). |
| Skills | `packages/skills` | Guides installed into agent skill directories (§17.2). |

## 4.2 Processes and origins

One server process listens on two origins:

| Origin | Default (dev) | Config | Serves | Cookies |
| --- | --- | --- | --- | --- |
| **App origin** | `http://localhost:7420` | `AWIKI_PUBLIC_URL` | API, reader shell, static UI | Session cookie, `HttpOnly; SameSite=Lax` |
| **Content origin** | `http://127.0.0.1:7421` | `AWIKI_CONTENT_URL` | Page bodies, assets, app bundles | **Never** |

The content origin must be a different site from the app origin in production (e.g. `wiki.example.com` and `wiki-content.example.net`), so that even a sandbox escape cannot read app cookies. In dev, `localhost` vs `127.0.0.1` on different ports is enough. See §8.3 and DECISIONS D9.

## 4.3 Technology choices

| Area | Choice | Why |
| --- | --- | --- |
| Language | TypeScript, Node ≥ 22, ESM | One language across CLI, server, browser UI and `core`; agents and contributors know it; npm is where agents install CLIs |
| HTTP | Hono | Small, fast, runs on Node and edge runtimes; `app.request()` makes tests cheap |
| DB access | Kysely (query builder) + plain SQL migrations | Typed queries over both SQLite and Postgres; migrations stay readable SQL (D6) |
| SQLite driver | `better-sqlite3` | Mature, synchronous, fast; `node:sqlite` can replace it when stable |
| Full-text | SQLite FTS5 / Postgres `tsvector` | Built in, no extra service |
| Vectors | Bytes in our own table, compared in process | No native module or extension; optional (D41) |
| Blobs | Local disk / S3-compatible | Content-addressed (§6.2); merged in #18 |
| HTML parsing | `htmlparser2` | Pure JS, works in `core`; merged in #19 |
| Reader UI | Preact + Vite | Small bundle injected around pages (D7) |
| Headless browser | Playwright Chromium, optional | Covers, PDF, app text extraction; features degrade if absent |
| Tests | Vitest; real HTTP app + in-memory SQLite + temp blob dir | AGENTS.md › Testing |

## 4.4 Request lifecycle

1. **Authenticate**: session cookie (browser) or `Authorization: Bearer awiki_…` (CLI/MCP). Produces an `Actor` (§12.1).
2. **Idempotency**: writes with `Idempotency-Key` replay a stored response if seen (§9.4).
3. **Resolve**: selector → page id, alias redirect, version (§5.3).
4. **Authorise**: exactly one of `canRead` / `canEdit` / `canManage` (§12.4).
5. **Act** in one DB transaction; blob writes happen before the transaction (blobs are idempotent).
6. **Emit** events into the outbox in the same transaction (§15.1).
7. **Respond** with JSON, or a typed error (§9.3, `docs/errors.md`).

## 4.5 Jobs

An in-process queue backed by a `jobs` table (so jobs survive restarts and can be claimed by any instance with `SELECT … FOR UPDATE SKIP LOCKED` on Postgres or a single worker on SQLite).

| Job | Trigger | Effect |
| --- | --- | --- |
| `render` | new version | Markdown rendition → blob, `renditions` row (§13.1) |
| `index` | new version, rename, upgrade | Search index rows (§13.2). Runs without a queue: it compares `search_pages` with the live pages (D39) |
| `cover` | new version (if Chromium) | Screenshot of the first screen → asset (§14.6) |
| `crop` | `awiki comments --images` | Photograph what a comment is about, cache by comment (§11.4) |
| `pdf` | `awiki pdf` | Print with Chromium, cache by version (§14.5) |
| `kb-sync` | page change in a mounted scope | Bumps the change feed cursor (§13.5) |
| `webhook` | outbox event | Deliver with retries (§15.3) |
| `cleanup` | hourly | Expire passes, idempotency keys, handoffs; purge soft-deleted pages after 30 days (§18.4) |

Jobs are idempotent and keyed (`render:v_…`) so double scheduling is harmless.

The worker (`packages/server/src/jobs/`) claims a job by marking it `running` with a lease (`locked_until`, renewed while it runs); a job whose lease ran out is ready again, so a crashed instance loses nothing. A handler that throws is retried with exponential backoff (default 10 s doubling, five attempts); after the last attempt the job is `failed` with `last_error` and `attempts` kept. Each attempt has a time limit (`timeoutMs` per job type, default 10 min); past it the handler is aborted, the attempt counts as failed and the worker moves on. Writes about a running job are fenced on its attempt number: a worker whose lease ran out and was taken over changes nothing, and when a renewal finds the lease gone the handler is aborted. Leases compare `locked_until` with each instance's own clock, so instances need roughly synchronised clocks (NTP); the 5-minute lease tolerates skew of seconds. On shutdown the worker stops claiming at once (a claim already in flight is undone) and waits for running jobs up to `job_shutdown_ms` (§18.2); past that it aborts them and puts them back in the queue. Queue depth is `awiki_jobs{type,state}` on `/metrics` (§18.6).

Handlers must honour the `AbortSignal` they are given: when it fires (timeout, lost lease or shutdown), the handler stops at once and makes no further writes. A handler that cannot stop mid-way checks the signal between steps. Because an aborted attempt may be retried while a slow handler is still unwinding, every handler must also be idempotent. Re-enqueueing a key whose job is `done` or `failed` does nothing; re-running a failed job will be an explicit retry, not a new enqueue.

Job errors go to `jobs.last_error` and the server log, which operators read without `canRead` on every page, so handlers never put page titles, page ids or page text in errors or log lines; the job key is the only reference (hard rule 9).

## 4.6 Scaling path

| Stage | Shape |
| --- | --- |
| Laptop / small team | One process, SQLite, data dir. `awiki server --data ./awiki-data` |
| Team | One process, Postgres, S3-compatible store, Chromium sidecar |
| Organisation | N stateless instances behind a load balancer, shared Postgres + S3; SSE fan-out through Postgres `LISTEN/NOTIFY` (§15.2) |

Nothing in the design requires sticky sessions or local disk once Postgres + S3 are configured.
