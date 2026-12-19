# Error codes (v0.1 draft)

Every error returned by the API, the CLI and the MCP server. The code-side source of truth is `packages/core/src/errors.ts`; `api/openapi.yaml` (`ErrorCode`) lists the same set. Keep the three in sync; a test will check it. Status: **proposed** (DECISIONS D3).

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
| `request_id` | yes | Same as the `X-Request-Id` header. |
| `retryable` | yes | `true`: retrying the same request (same idempotency key) is safe and may succeed. |

Unknown codes: clients fall back to the HTTP status (429/503 → back off and retry; other 4xx → don't retry; 5xx → internal).

Unexpected server errors are always `internal` with a generic message; stack traces and internals never leave the server (`toErrorBody`).

## 2. Codes

| Code | HTTP | Retryable | When | `details` | CLI exit |
| --- | --- | --- | --- | --- | --- |
| `invalid_argument` | 400 | no | Bad selector, bad field, bad flag combination | `{ field?, reason? }` | 2 |
| `unauthenticated` | 401 | no | No or invalid session/token, token expired or revoked | `{ reason: "missing" \| "invalid" \| "expired" \| "revoked" }` | 3 |
| `forbidden` | 403 | no | Authenticated but not allowed; password page locked; token scope missing | `{ need: "read" \| "edit" \| "manage" \| "<scope>", reason?: "password_required" \| "scope" \| "space_restricted" }` | 4 |
| `not_found` | 404 | no | No such resource, **or** exists but unreadable (§12.9) | `{}` (never confirms existence) | 5 |
| `gone` | 410 | no | Soft-deleted page, shown only to those who can manage it | `{ deleted_at, purge_at }` | 5 |
| `conflict` | 409 | no | Stale base version; slug taken or aliased; asset still referenced; review server owned by another session | `{ reason: "stale_base" \| "slug_taken" \| "slug_aliased" \| "referenced" \| "owned", … }` | 6 |
| `payload_too_large` | 413 | no | Body, upload or bundle over the limit (D18) | `{ limit, size }` | 2 |
| `idempotency_key_reused` | 422 | no | Same `Idempotency-Key`, different request | `{ key }` | 2 |
| `rate_limited` | 429 | yes | Over a rate limit; `Retry-After` header set | `{ retry_after_ms }` | 7 |
| `unavailable` | 503 | yes | Dependency down (DB, blob store, Chromium for PDF/app extraction) | `{ dependency }` | 7 |
| `internal` | 500 | no | Anything else | `{}` | 1 |

`conflict` details by reason:

| `reason` | Extra fields | Typical `next` |
| --- | --- | --- |
| `stale_base` | `base: VersionRef`, `live: VersionRef & { author, created_at }` | `awiki pull <page>`, `awiki diff <page> --from <base> --to <live>` |
| `slug_taken` | `page: { id, address }` | `awiki publish <file> --slug <other>` |
| `slug_aliased` | `alias_of: { id, address }` | `awiki open <alias_of>`, `awiki publish <file> --slug <slug>` (takes over, D13) |
| `referenced` | `referenced_by: [{ page, version }]` | — |
| `owned` | `owner_session` | `awiki review wait --takeover` |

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

## 4. Changes from merged code

`core/errors.ts` (#16) has `invalid_argument`, `unauthenticated`, `forbidden`, `not_found`, `conflict`, `internal` and no `next` / `request_id` / `retryable`. Adopting D3 adds `gone`, `payload_too_large`, `idempotency_key_reused`, `rate_limited`, `unavailable` and the three fields.
