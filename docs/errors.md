# Error codes (v0.1)

Every error returned by the API, the CLI and the MCP server. The code-side source of truth is `packages/core/src/errors.ts` (`ERROR_STATUS`, `ERROR_RETRYABLE`, `ERROR_EXIT`); `api/openapi.yaml` (`ErrorCode`) lists the same set. `packages/core/test/contract.test.ts` checks that the three agree, including the HTTP status, retryable and CLI exit columns of §2. Status: **decided** (DECISIONS D3, #25).

## 1. Shape

```json
{
  "error": {
    "code": "conflict",
    "message": "pg_7f3k2m9qx0ab changed since v3: the live version is v4.",
    "hint": "Pull the live version, merge your changes, then publish again.",
    "next": ["awiki pull pg_7f3k2m9qx0ab", "awiki diff pg_7f3k2m9qx0ab --from 3 --to 4"],
    "details": { "reason": "stale_base", "base": { "id": "v_…", "number": 3 }, "live": { "id": "v_…", "number": 4 } },
    "request_id": "req_…",
    "retryable": false
  }
}
```

| Field | Always | Meaning |
| --- | --- | --- |
| `code` | yes | Stable, lower `snake_case`. Never changes meaning once released. |
| `message` | yes | English, for people. May change; don't parse it. |
| `hint` | yes (may be `null`) | One sentence: what to do next. |
| `next` | yes (may be `[]`) | Commands to copy, placeholders filled. Agents read this first. |
| `details` | when useful | Per-code structured data (table below). |
| `request_id` | yes (may be `null`) | Same as the `X-Request-Id` header. `null` only for errors raised locally by the CLI or MCP server before any request was made (e.g. a bad flag). |
| `retryable` | yes | `true`: retrying the same request (same idempotency key) is safe and may succeed. |

Unknown codes: clients fall back to the HTTP status (429/503 → back off and retry; other 4xx → don't retry; 5xx → internal).

Unexpected server errors are always `internal` with a generic message; stack traces and internals never leave the server (`toErrorBody`).

## 2. Codes

| Code | HTTP | Retryable | When | `details` | CLI exit |
| --- | --- | --- | --- | --- | --- |
| `invalid_argument` | 400 | no | Bad selector, bad field, bad flag combination | `{ field?, reason? }` | 2 |
| `unauthenticated` | 401 | no | No or invalid session/token, token expired or revoked | `{ reason: "missing" \| "invalid" \| "expired" \| "revoked" }` | 3 |
| `forbidden` | 403 | no | Authenticated but not allowed; password page locked; token scope missing; commenting while signed out or with comments turned off; claiming a handoff that targets someone else | `{ need: "read" \| "edit" \| "manage" \| "comment" \| "handoff" \| "<scope>", reason?: "password_required" \| "scope" \| "space_restricted" \| "comments_off" \| "not_target" }` | 4 |
| `not_found` | 404 | no | No such resource, **or** exists but unreadable (§12.9) | `{}` (never confirms existence) | 5 |
| `gone` | 410 | no | Soft-deleted page, shown only to those who can manage it | `{ deleted_at, purge_at }` | 5 |
| `conflict` | 409 | no | Stale base version; slug taken or aliased; asset still referenced; review server owned by another session; removing a space's last admin; handle taken at sign-up; folder name taken; a handoff in the wrong state, reserved, held by someone else, already open, or on a resolved thread; an access request for access the caller already has, or deciding one that is already decided | `{ reason: "stale_base" \| "slug_taken" \| "slug_aliased" \| "referenced" \| "owned" \| "last_admin" \| "handle_taken" \| "folder_name_taken" \| "handoff_open" \| "handoff_state" \| "handoff_reserved" \| "handoff_claimed_elsewhere" \| "thread_resolved" \| "already_has_access" \| "access_request_decided", … }` | 6 |
| `payload_too_large` | 413 | no | Body, upload or bundle over the limit (D18), or an upload over the space's quota | `{ limit, size }`; quota: `{ reason: "quota" \| "pending", limit, used, size }` | 2 |
| `idempotency_key_reused` | 422 | no | Same `Idempotency-Key`, different request | `{ key }` | 2 |
| `rate_limited` | 429 | yes | Over a rate limit; `Retry-After` header set | `{ retry_after_ms }` | 7 |
| `unavailable` | 503 | yes | Dependency down (DB, blob store, Chromium for PDF/app extraction) | `{ dependency }` | 7 |
| `internal` | 500 | no | Anything else | `{}` | 1 |
| `verify_failed` | 500 | no | `awiki server verify` (§18.3) found a problem: missing or corrupt blobs, a failing `quick_check`, or an awiki database too damaged to read (`SQLITE_CORRUPT`; Postgres `XX001`/`XX002`). Raised only by the CLI, never over HTTP | `{ missing_blobs, corrupt_blobs, quick_check_problems }` (counts; `null` = not checked) | 9 |

`verify_failed` is a verdict on the data, not on the request: restore another backup, then verify again. Its HTTP status only matters to a client that doesn't know the code; 500 makes it fall back to `internal`, which is what verify used before. In `details`, `missing_blobs` and `corrupt_blobs` are `null` when the database was too damaged to read the versions, and `quick_check_problems` is `null` on Postgres or when SQLite failed before `quick_check` finished. A file that isn't an awiki database stays `invalid_argument`; one that can't be opened stays `unavailable`.

`conflict` details by reason:

| `reason` | Extra fields | Typical `next` |
| --- | --- | --- |
| `stale_base` | `base: VersionRef`, `live: VersionRef & { author, created_at }` | `awiki pull <page>`, `awiki diff <page> --from <base> --to <live>` |
| `slug_taken` | `page: { id, address }` | `awiki publish <file> --slug <other>` |
| `slug_aliased` | `alias_of: { id, address }` | `awiki open <alias_of>`, `awiki publish <file> --slug <slug>` (takes over, D13) |
| `referenced` | `referenced_by: [{ page, version }]`, the live versions that use the asset; `hidden`: how many more are on pages the caller can't read | — |
| `owned` | `owner_session` | `awiki review wait --takeover` |
| `last_admin` | — | `awiki space members <name> --add <user> --role admin` |
| `handle_taken` | `field: "handle"` | `awiki invite accept <url> --handle <other>` |
| `folder_name_taken` | `folder: { id, path }` | `awiki folder ls --space <s>` |
| `handoff_open` | `handoff: { id, state }` (the thread's unfinished handoff) | `awiki handoff ls --page <page>` |
| `handoff_state` | `handoff: { id, state }` (claim needs `pending`; working, done and failed need `claimed` or `working`) | `awiki watch` |
| `handoff_reserved` | `handoff: { id, state }`, `until` (the publishing session claims first, D21) | `awiki watch` after `until` |
| `handoff_claimed_elsewhere` | `handoff: { id, state }` (another token holds the claim) | `awiki watch` |
| `thread_resolved` | — | `awiki comment --reopen <cm_>` |
| `already_has_access` | `level: "read" \| "edit" \| "manage"` (only callers who can read the page get this) | `awiki open <page>` |
| `access_request_decided` | `request: { id, state }` | `awiki access pending` |

## 3. CLI exit codes

| Exit | Meaning | From |
| --- | --- | --- |
| 0 | Success, including `unchanged` publishes | |
| 1 | Internal or unexpected error | `internal` |
| 2 | Usage error | `invalid_argument`, `payload_too_large`, `idempotency_key_reused`, local argument errors |
| 3 | Sign in needed | `unauthenticated` |
| 4 | Not allowed | `forbidden` |
| 5 | Not found / gone | `not_found`, `gone` |
| 6 | Conflict: pull, merge, retry | `conflict` |
| 7 | Retryable failure after the CLI's own retries | `rate_limited`, `unavailable`, network errors |
| 8 | Wait timed out with nothing to report (`watch`, `review wait`) | |
| 9 | Verify found damaged or missing data (`awiki server verify`) | `verify_failed` |

## 4. In code

- `new AwikiError(code, message, { hint, next, details, retryable })`; `retryable` defaults to `ERROR_RETRYABLE[code]`.
- `error.toBody(requestId)` builds the wire body; `toErrorBody(thrown, requestId)` does the same for anything thrown, turning unknown errors into a generic `internal`.
- The server stamps `X-Request-Id` on every response and passes it to the body.
- The CLI exits with `error.exitCode` (`ERROR_EXIT[code]`).
