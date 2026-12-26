# 9. HTTP API v1

The contract file is `api/openapi.yaml` (issue #4). This section is what it is written from; where they disagree after #4 merges, the OpenAPI file wins.

## 9.1 Conventions

- Base path `/api/v1`. JSON in and out (`Content-Type: application/json; charset=utf-8`), except blob uploads.
- Auth: session cookie or `Authorization: Bearer awiki_…` (§12.6). Unauthenticated requests act as the anonymous actor.
- Field names `snake_case`. Timestamps are integers (ms since epoch, UTC). Ids as in §5.2.
- Lists: `?limit=` (default 50, max 200) and `?cursor=`; responses `{ items: [...], next_cursor: string|null }`. Cursors are opaque.
- Every response carries `X-Request-Id: req_…`.
- Reads of moving things (live version) return the concrete version they served.
- Breaking changes go to `/api/v2` (AGENTS.md › Conventions).

## 9.2 Resources

| Resource | Shape (abridged) |
| --- | --- |
| `Page` | `{ id, space: { id, name }, slug, address, url, title, kind, owner: UserRef, visibility, link_edit, display, live: VersionRef, created_at, updated_at, deleted_at, permissions: { read, edit, manage } }` |
| `Version` | `{ id, number, kind, title, note, size, sha256, author: UserRef, base: VersionRef|null, forced, provenance?, created_at }` (provenance only for managers and the author) |
| `VersionRef` | `{ id, number }` |
| `UserRef` | `{ id, handle, display_name }` |
| `Rendition` | `{ version: VersionRef, title, markdown, data, checks, renderer }` |
| `Comment` | `{ id, thread_id, parent_id, author, body, anchor?, anchor_version?, state?, resolved?, reactions, created_at, edited_at }` |
| `Handoff` | `{ id, page, thread_id, state, requested_by, target_session, note, result_version, created_at, updated_at, expires_at }` |

## 9.3 Errors

One shape everywhere, defined in `core/errors.ts` (merged in #16) and listed in `docs/errors.md`:

```json
{ "error": { "code": "conflict", "message": "…", "hint": "…", "next": ["awiki pull pg_…"], "details": {}, "request_id": "req_…", "retryable": false } }
```

`next`, `request_id` and `retryable` are always present (D3); `request_id` is `null` only for errors raised locally by a client.

## 9.4 Idempotency

Every write accepts `Idempotency-Key: <1–128 printable chars>`. The server stores `(actor, key) → (method, route, sha256(body), status, response)` for 7 days (D4).

- Same actor, key, method, route and body → the stored response is returned with `Idempotent-Replayed: true`.
- Same key, different body → `422 idempotency_key_reused`.
- The CLI sends a fresh key per logical operation and reuses it on retries (§10.7).
- The key row is inserted **in the same transaction** as the write. A racing retry then blocks on the key, sees a unique violation once the first commits, rolls back and replays the stored response, so a write never runs twice.

## 9.5 Routes: v0.1

| Method & path | Purpose | Permission |
| --- | --- | --- |
| `GET /health` | Liveness + version (merged in #15) | none |
| `GET /ready` | DB and blob store reachable | none |
| `POST /auth/login` | Local account login → session cookie | none |
| `POST /auth/logout` | | session |
| `POST /auth/cli/start` | Start CLI login: returns `{ code, verify_url, poll_token }` | none |
| `POST /auth/cli/poll` | CLI polls until the user approves in the browser → token | poll token |
| `GET /me` | Current actor, scopes | any |
| `GET /tokens` · `POST /tokens` · `DELETE /tokens/:id` | Manage own API tokens | session or token with `tokens` scope |
| `PUT/DELETE /me/avatar` · `GET /users/:user/avatar` | Profile picture (D33) | signed-in |
| `PATCH /me/profile` · `PUT /me/password` | Display name; password (needs the current one, ends other sessions) | any signed-in actor |
| `GET /me/sessions` · `DELETE /me/sessions` · `DELETE /me/sessions/:id` | Signed-in browsers; end all others or one (D30) | session or token with `tokens` scope |
| `GET /spaces/:name/folders` · `POST /spaces/:name/folders` · `PATCH/DELETE /folders/:id` · `PUT/DELETE /folders/:id/pages/:page` | Folders (D31); a folder's pages are `GET /pages?folder=fd_…` | list: role in the space; change: `canCreateIn` (+ `canRead` to add a page) |
| `GET /invites` · `POST /invites` · `DELETE /invites/:id` | Invite links (D30) | deployment `admin` (token: `admin` scope) |
| `POST /invites/check` · `POST /invites/accept` | Look up an invite code; create an account from it | none (rate-limited) |
| `GET /spaces` · `POST /spaces` · `GET /spaces/:name` | Spaces visible to me; create team space | member |
| `POST /pages` | **Publish** a new page (§7) | `canCreateIn(space)` |
| `POST /pages/:id/versions` | **Publish** a new version (§7) | `canEdit` |
| `GET /resolve?ref=` | Resolve any selector (§5.3) to `{ page, version }`; follows aliases | `canRead` |
| `GET /pages` | List pages I can read (`?space=&kind=&q=&owner=me`) | filtered by `canRead` |
| `GET /pages/:id` | Page metadata (`?version=N`) | `canRead` |
| `PATCH /pages/:id` | Rename slug, move space, visibility, password, `link_edit`, display | `canManage` (display: `canEdit`) |
| `DELETE /pages/:id` · `POST /pages/:id/restore` | Soft delete / restore | `canManage` |
| `GET /pages/:id/versions` | History | `canRead` |
| `GET /pages/:id/content?version=` | Raw body (`text/html`, `text/markdown`) | `canRead` |
| `GET /pages/:id/rendition?version=&section=` | Markdown rendition (§13.1) | `canRead` |
| `GET /pages/:id/diff?from=&to=` | Unified diff of bodies (`text`) and of renditions (`markdown`) | `canRead` |
| `POST /pages/:id/passes` | Content-origin pass (§8.3) | `canRead` |
| `POST /pages/:id/unlock` | Password pages: `{ password }` → unlock cookie for this page (§12.2) | none |
| `GET /pages/:id/grants` · `PUT /pages/:id/grants/:user` · `DELETE …` | Per-page grants | `canManage` |
| `GET /spaces/:name/members` · `PUT /spaces/:name/members/:user` · `DELETE …` | Team space members (D26) | list: space member; change: space `admin` |

## 9.6 Routes: later milestones

| Milestone | Routes |
| --- | --- |
| v0.1 (D32) | `GET/POST /pages/:id/comments`, `PATCH/DELETE /comments/:id`, `POST /comments/:id/resolve`, `/reopen`, `PUT/DELETE /comments/:id/reactions/:name` |
| v0.2 | `POST /comments/:id/handoffs`, `GET /handoffs?role=&state=&page=`, `GET /handoffs/:id`, `POST /handoffs/watch` (long poll that claims), `POST /handoffs/:id/{claim,working,done,failed}`, `GET /pages/:id/events` (SSE), `GET /events` (SSE, mine), `PUT/DELETE /pages/:id/subscription` |
| v0.3 | `GET /search?q=&space=&folder=&kind=`, `GET /pages/:id/related`, `GET /notifications`, `POST /notifications/read` (D40), `GET/POST /pages/:id/share-links`, `DELETE /share-links/:id`, `POST /share-links/redeem` (secret in the body, D38), `POST /pages/:id/access-requests`, `GET /access-requests` (pages I manage), `POST /access-requests/:id/{approve,reject}`, space members |
| v0.4 | `POST /blobs:check`, `PUT /blobs/:sha256`, `GET/POST /assets`, `GET/DELETE /assets/:id`, `GET /assets/:id/content`, `GET /pages/:id/assets`, `POST/GET /pages/:id/pdf`, `GET /pages/:id/cover`, `POST/GET /comments/:id/crop`, app publish via manifest (§14.4) |
| v0.5 | `GET /changes?since=&scope=` (change feed for mounts, §13.5), OIDC routes, webhooks (`/webhooks…`) |

## 9.7 Example: publish

```http
POST /api/v1/pages/pg_7f3k2m9qx0ab/versions
Authorization: Bearer awiki_…
Idempotency-Key: 3b0c…
Content-Type: application/json

{ "content": "<!DOCTYPE html>…", "base_version": "v_aaaaaaaaaaaa", "note": "fix region table",
  "provenance": { "client": "awiki/0.1.0", "source": "report.html", "git": { "commit": "9c0eea7", "dirty": false },
                  "agent": { "name": "claude-code", "session": "…" } } }
```

```http
201 Created
{ "page": { "id": "pg_7f3k2m9qx0ab", "address": "awiki://alice/q4-latency-report", "url": "https://wiki.example.com/p/pg_7f3k2m9qx0ab", … },
  "version": { "id": "v_bbbbbbbbbbbb", "number": 5, … },
  "unchanged": false }
```

## 9.8 Rate limits

Initial values per actor (D18): 60 writes/min, 600 reads/min, 10 publishes/min per page. Exceeding returns `429 rate_limited` with `retryable: true` and `Retry-After`.
