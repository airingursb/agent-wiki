# 7. Publishing

## 7.1 What a publish is

A publish turns some bytes into a new version of a page, or into a new page with version 1. It is the one write path for page content: the CLI, MCP, the browser (later, for web edits) and integrations all call the same route (§9.6).

## 7.2 Inputs

| Field | Required | Notes |
| --- | --- | --- |
| `content` | yes, or `manifest` | UTF-8 text for `html` / `md` / `slides` |
| `manifest` | for `app` | The app's files by hash, uploaded before (§14.4, D45) |
| `kind` | no | Inferred: `.md` → `md`; HTML with ≥ 2 top-level `section.slide` → `slides`; otherwise `html` (§7.5) |
| `page` | for updates | Page id; omitted when creating |
| `space`, `slug` | for creates | Default space: the actor's personal space; default slug: from the resulting title (`untitled` if nothing is left), de-duplicated with `-2`, `-3` |
| `title` | no | On create: rendition title (`<title>`, first `<h1>`, first `#`), then the base name of `provenance.source` without extension, then `Untitled`. On update: the live version's title, so an omitted title never resets one set earlier and the unchanged check (§7.7) stays stable |
| `note` | no | One line, ≤ 200 chars: what changed |
| `base_version` | for updates | The version the writer last saw. Required unless `force: true`; missing → `400 invalid_argument` with `next: ["awiki publish <file> --base <version>"]` |
| `force` | no | Publish even if `base_version` is stale. Recorded (§7.4) |
| `visibility` | no | On create: space default. On update: unchanged unless given (needs `canManage`) |
| `provenance` | no | §7.6 |
| `Idempotency-Key` header | recommended | §9.4 |

Limits (initial values, D18): body ≤ 10 MiB after asset extraction; inline `data:` images > 64 KiB are extracted to assets by the CLI (§14.1).

## 7.3 Algorithm

```text
publish(actor, input):
  1. validate input; infer kind; compute title fallback
  2. bytes = utf8(content); sha = sha256(bytes)
  3. blobs.put(bytes)                         # idempotent, outside the transaction
  4. BEGIN
     if input.page is absent:                 # create
        require canCreateIn(actor, space)
        slug = input.slug ?? uniqueSlug(space, title)
        if (space, slug) is a live page → conflict(slug_taken)
        if (space, slug) is an alias   → conflict(slug_aliased) unless input.slug given (D13)
        insert pages(live_number = 0, …)
     page = SELECT … FROM pages WHERE id = ? (FOR UPDATE on PG)
     require canEdit(actor, page)
     if page.deleted_at → gone
     if page.live_number > 0:
        if sha == live.body_sha256 and kind/title unchanged → return { unchanged: true, version: live }   (§7.7)
        if base_version != page.live_version_id and not force → conflict(stale_base)                    (§7.4)
     n = page.live_number + 1
     insert versions(number = n, base_version_id = base_version, forced = …, provenance, …)
     UPDATE pages SET live_version_id = v, live_number = n, title, kind, updated_at
       WHERE id = page.id AND live_number = n - 1                     # CAS; 0 rows → retry from 4 (max 3)
     insert events(page.published) ; insert jobs(render:v, index:v, cover:v)
     COMMIT
  5. return { page, version, url, unchanged: false }
```

SQLite serialises writers, so the CAS never fails there; on Postgres two concurrent publishes with the same base produce one success and one `conflict`, never two versions with the same number (invariant I1).

## 7.4 Conflict protection

The rule: **a write that did not see the live version does not replace it silently** (AGENTS.md hard rule 4).

```mermaid
sequenceDiagram
  participant A as Agent (local report.html, base v3)
  participant S as Server
  participant P as Person (browser)
  P->>S: web edit → v4
  A->>S: publish (base v3)
  S-->>A: 409 conflict { live: v4, base: v3 }
  A->>S: awiki pull report.html  (v4 → report.html.v4, or 3-way merge if possible)
  A->>S: publish (base v4) → v5
```

The `conflict` error carries:

```json
{
  "error": {
    "code": "conflict",
    "message": "pg_7f3k2m9qx0ab changed since v3: the live version is v4.",
    "hint": "Pull the live version, merge your changes, then publish again with --base v4.",
    "next": ["awiki pull pg_7f3k2m9qx0ab", "awiki diff pg_7f3k2m9qx0ab --from 3 --to 4"],
    "details": { "reason": "stale_base", "base": { "id": "v_…", "number": 3 }, "live": { "id": "v_…", "number": 4, "author": "usr_…", "created_at": 1766140000000 } }
  }
}
```

`force` exists for cases where the writer knows better (e.g. reverting vandalism). Forced versions are marked `forced = 1` and shown in history; the overwritten version stays in history, so nothing is lost.

The CLI's side (bindings, pull, 3-way merge of text) is in §10.5.

## 7.5 Kind detection

| Input | Kind |
| --- | --- |
| `--kind` given | that kind (validated: `slides` must pass `isSlideDeck`) |
| file ends with `.md` / `.markdown`, or `--stdin --kind md` | `md` |
| HTML with ≥ 2 top-level `<section class="slide">` | `slides` (`core/rendition`, merged in #19) |
| directory with `--app` | `app` |
| otherwise | `html` |

A page's kind follows its live version; switching kind between versions is allowed.

## 7.6 Provenance

Every version records where it came from. The CLI fills what it can; the server adds what it knows.

| Field | Source | Example |
| --- | --- | --- |
| `actor` | server | `usr_…` (owner of the token or session) |
| `token` | server | `tk_…` |
| `client` | CLI | `awiki/0.1.0 node/22.17.0 darwin-arm64` |
| `host` | CLI | hostname, hashed unless `--provenance full` (D19) |
| `cwd` | CLI | path relative to the git root when inside a repo, else basename |
| `source` | CLI | file path relative to cwd |
| `git` | CLI | `{ remote, commit, dirty }` when the source is in a git repo |
| `agent` | CLI, from env | `{ name: "claude-code", session: "…" }` from known env vars (`CLAUDE_SESSION_ID`, `CODEX_SESSION_ID`, …) or `AWIKI_AGENT_SESSION` |
| `via` | server | `cli`, `mcp`, `web`, `api` |

Provenance is visible to the page's managers (`canManage`) and to the version's author; other readers see only author and time (§12.4). The `agent.session` is what handoffs target (§11.5).

## 7.7 Unchanged publishes

Publishing bytes identical to the live version (same sha256, same kind and title) creates no version and returns `unchanged: true` with the live version. This keeps agents that republish on every run from inflating history. A changed `note` alone does not create a version.

## 7.8 Renames, moves, deletes

| Operation | Effect |
| --- | --- |
| Rename (`slug`) | `pages.slug` changes; old `(space, slug)` becomes an alias |
| Move to another space | Needs `canManage` on the page and `canCreateIn` the target; old address becomes an alias; grants are kept; space membership changes who can see it (§12.3) |
| Retitle | New title is metadata of the next version; a title-only change creates a version with the same body (title is part of the version) |
| Delete | Soft: `deleted_at` set; page disappears from lists and search; URL returns `gone` to managers with a restore hint, `not_found` to everyone else (§12.9); purged after 30 days (§18.4) |
| Restore | Clears `deleted_at`; aliases and grants intact |

## 7.9 Web edits

v0.x has no rich editor. Two browser-side writes still produce versions through the same path:

- **Revert** to an older version (creates a new version with that body; base = live).
- **Accept a suggestion** (v0.5+, §20).

Both carry `via: web` provenance and a base version, so the conflict rule holds for browsers as well.
