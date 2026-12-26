# Decisions to confirm

Choices the design (`docs/design/`) makes that are not obvious, that differ from the README or from merged code, or that the contract files (#4, #5, #6) depend on. Each has a **recommendation** and why. Maintainers go through them: agree → the contract files follow the recommendation; disagree → change it here and in the design section in the same PR.

Status: **proposed** unless an entry says otherwise, until the `contract` PR that adopts it merges. Mark an entry **decided** (with the PR number) when it does.

Terms: *contract files* = `api/openapi.yaml`, `packages/server/migrations/0001_init.sql`, `docs/errors.md`, `packages/core/src/permissions.ts`.

---

## Identity and naming

### D1. More id prefixes

- Status: **decided** (#25, `core/ids.ts`).
- Context: `core/ids.ts` (#16) has `pg v cm ast sp fd ho tk`. The schema also needs users, sessions, share links, access requests, events, webhooks, jobs, and request ids.
- **Recommendation**: add `usr_`, `ses_`, `sl_`, `ar_`, `ev_`, `wh_`, `job_`, `req_`. Same 12-char body.
- Why: one generator, one validator, ids self-describe in logs and errors. `usr_` rather than `u_` so it reads clearly next to handles.
- Code change: `ID_PREFIXES` in `core/ids.ts`.

### D2. Personal space name = user handle

- Status: **decided** (#23), enforced by the app: a user and their personal space (named with the handle) are created in one transaction, so a handle that matches an existing space name fails on `spaces.name UNIQUE`. The schema guarantees unique space names and one personal space per user, not that the name equals the handle. Handle renames (and space aliases) wait until a rename command exists.

- **Recommendation**: every user gets a personal space whose `name` is their handle; spaces and handles share one namespace (a team space can't be called `alice` if a user `alice` exists, and vice versa). Handles and space names use the slug rule (`[a-z0-9]` + inner hyphens, 1–64).
- Why: `awiki://alice/q4-report` reads naturally; no `~` or `u/` prefix to explain; default publish target needs no flag.
- Also decide: whether renaming a handle renames the personal space (recommended: yes, old name becomes a space alias).

## Errors and API

### D3. Error shape and codes

- Status: **decided** (#25, `core/errors.ts`, `docs/errors.md`, `api/openapi.yaml`).
- Context: merged `core/errors.ts` has `{ code, message, hint, details? }` and six codes. hum's experience: agents act fastest on a list of exact next commands.
- **Recommendation**:
  - Keep lower-case `snake_case` codes (already merged).
  - Add `next: string[]` (commands to copy, placeholders filled in), `request_id`, `retryable: boolean`. Keep `hint` (one sentence for people).
  - Codes for v0.1: `invalid_argument`, `unauthenticated`, `forbidden`, `not_found`, `gone`, `conflict`, `payload_too_large`, `idempotency_key_reused`, `rate_limited`, `unavailable`, `internal`. Full table in `docs/errors.md`.
- Why: `gone` lets owners see a restore hint for deleted pages (§12.9); `payload_too_large` and `rate_limited` are distinct actions for agents; `retryable` lets clients retry without hardcoding codes.
- Code change: `AwikiError` gets `next` and `retryable` options; `ERROR_STATUS` grows.

### D4. Idempotency keys kept 7 days

- Status: **decided** (#25, `api/openapi.yaml`).
- **Recommendation**: 7 days, keyed by `(actor, key)`, body hash checked; mismatched body → `422 idempotency_key_reused`.
- Why: agents retry within minutes; a week covers paused sessions resumed later; the conflict rule (base version) is the real protection against duplicates after expiry, so longer retention buys little.

### D12. No symbolic version names

- Status: **decided** (#25, `api/openapi.yaml`).
- **Recommendation**: only `@N`, `@vN`, `@v_…` and "live" (no suffix). No `@latest`, `@published`, `@stable`.
- Why: one meaning per name; responses always return the concrete version, so clients pin follow-up reads.

### D13. Publishing to an aliased address

- Status: **decided** (#25, `api/openapi.yaml`).
- Context: after a rename, `team/old` is an alias of the page now at `team/new`.
- **Recommendation**: creating a page at `team/old` fails with `conflict` (`details.reason = "slug_aliased"`, `next` shows the page it points to) unless `--slug old` is given explicitly, in which case the alias is removed and the new page takes the slug.
- Why: an agent that blindly republishes a file whose binding was lost shouldn't silently hijack an address people bookmarked; an explicit choice is fine.

## Storage and schema

### D5. `readableWhere` next to `canRead`, proven equal by a property test

- Status: **decided** (#24).

- **Recommendation**: `core/permissions.ts` exports both the predicate and a Kysely expression; a property test (random actors, pages, grants, memberships in SQLite) asserts they agree. List/search code must use `readableWhere`; reviewers reject ad-hoc permission SQL.
- Why: hard rule 6 says "one permission check" but lists need SQL; this keeps one source and makes drift a failing test.
- Consequence: `core` depends on Kysely's types (type-only import in the predicate file, so `core` still has no runtime DB code).

### D6. Kysely + plain-SQL migrations, portable subset

- **Recommendation**: queries through Kysely (SQLite and Postgres dialects); migrations as `.sql` files run by a ~100-line runner; the portable subset of §6.1 (TEXT ids, BIGINT ms timestamps and sizes, INTEGER 0/1 booleans, TEXT JSON, CHECK instead of enums, no arrays); per-dialect file pairs only where no portable form exists (the outbox sequence, RLS, FTS/vector objects). Postgres connections install an int8 → number parser so both engines return integers.
- Why: typed queries without an ORM's magic; migrations reviewable as SQL; one migration set (hard rule 10).
- Alternatives considered: Drizzle (schema in TS, but dual-dialect support is weaker), raw SQL everywhere (no types).

### D14. Top-level folder name uniqueness enforced in the app

- Context: `UNIQUE (space_id, parent_id, name)` doesn't catch duplicates when `parent_id IS NULL` in either engine.
- **Recommendation**: check in the folder-create transaction; plus a partial unique index `ON folders (space_id, name) WHERE parent_id IS NULL` (both engines support it).
- Status: index added in `0005_folders` (D31).

### D27. Timestamps are integer milliseconds

- Status: **decided** (#23 schema: stored as `BIGINT` so they fit in Postgres; #25 `api/openapi.yaml`).
- **Recommendation**: every timestamp column and API field is an integer (ms since epoch, UTC). The CLI formats them for humans.
- Why: identical in SQLite and Postgres, no timezone ambiguity, trivially sortable; JSON stays simple.

### D28. Title is part of a version

- Status: **decided** (#23).

- **Recommendation**: `versions.title` is stored per version; changing only the title creates a new version with the same body blob; `pages.title` mirrors the live version.
- Why: history shows title changes; the "unchanged" check is "same body, kind and title" (§7.7). Cost: one row, no extra blob.

## Reader and security

### D7. Reader UI in Preact + Vite

- **Recommendation**: Preact (≈ 4 KB) with Vite builds for the shell and the bridge; no CSS framework.
- Why: the shell loads on every page view; small and fast beats ecosystem size here. React-compatible API keeps contributors productive.

### D8. Visitors are not "internal"

- Status: **decided** (#24).

- **Recommendation**: `internal` = signed-in `member` or `admin`. Visitors see only pages granted to them, pages in spaces they belong to, and `public` pages.
- Why: deployments invite outsiders; "internal" should mean what it says. See Q1 for a possible setting later.

### D9. Content origin on another site; external `https:` allowed by default

- **Recommendation**:
  - Production requires `content_url` on a different registrable domain than `public_url`; startup warns (doesn't fail) otherwise.
  - The iframe sandbox never includes `allow-same-origin`.
  - CSP allows `https:` sources by default (`content.external = "https"`), switchable to `"none"`.
- Why: different site + opaque origin is defence in depth against session theft; agent-written pages commonly use CDN libraries, and blocking them by default would break most pages on day one.

### D10. Passes: stateless HMAC, 10 minutes

- **Recommendation**: `payload.HMAC` passes, not stored; lifetime 10 minutes; the shell refreshes before expiry; the content origin serves only the version and assets named by the pass.
- Why: no DB lookup on content requests; revocation delay ≤ 10 minutes is acceptable for reading (writes are checked on every API call).

### D11. Bridge messages never trigger writes

- **Recommendation**: the shell treats every `postMessage` from the iframe as untrusted data. Messages can move the UI (scroll, highlight, show a selection popover), but a write (comment, handoff, react, share) always needs a click or keypress inside the shell's own UI.
- Why: author scripts can forge bridge messages (§16.1 T2).

### D17. Re-anchoring in the browser, not written back

- Status: **decided** (#101).
- **Recommendation**: the bridge re-anchors on load; results aren't saved; the server only computes a `found_in_live` hint for the CLI.
- Why: the browser has the real DOM; writing back re-anchored positions would compound errors across versions.
- **Details**:
  - The hint is computed from the live version's stored body, not from the rendition: the rendition is Markdown, so its `**`, `|` and link syntax would hide unchanged quotes.
  - It is opt-in (`GET /pages/{id}/comments?found_in_live=true`, sent by `awiki comments`), so the reader's thread refreshes don't pay for it.
  - It is `true`, `false` or `null`. Null means the server can't tell (the text may be drawn by scripts, an element anchor without `text`, a search over budget): an agent should open the page rather than assume the text is gone.
  - Matching is one function in `core`, shared by the bridge, the server and the CLI, so they agree on what "still there" means.

### D20. No permission cache

- **Recommendation**: evaluate permissions on every API request in v0.x; passes (D10) already avoid checks on content requests.
- Why: correctness over speed until measurements say otherwise; caching permissions is a classic source of leaks after revocation.

### D25. When `read` wraps content as untrusted

- **Recommendation**: wrap unless every version of the page was authored by the reading actor's user. Comments are always wrapped (except the actor's own, which are still marked but not wrapped).
- Why: an agent reading its own page doesn't need the noise; anything with another author might carry injected instructions.

## Publishing and the CLI

### D15. diff3 merge lives in `core`

- Status: **decided** (#28): own implementation in `core/src/diff/` (Myers with patience anchoring and a work budget, diff3 merge), no dependency.

- **Recommendation**: line-based diff and diff3 in `core` (own implementation or a small dependency), used by `awiki diff`, `awiki pull` and the local review server.
- Why: one merge behaviour everywhere; testable without I/O.

### D18. Initial limits

- Status: **decided** (#25; body size and list page size are in `api/openapi.yaml`, the rest are config defaults).

| Limit | Initial value |
| --- | --- |
| Page body (after asset extraction) | 10 MiB |
| Inline image extracted to an asset | > 64 KiB |
| Asset upload | 50 MiB |
| App bundle | 200 MiB, 5,000 files |
| Quota (assets and app files) | 1 GiB per personal space, 5 GiB per team space |
| Comment body | 10,000 chars |
| Note | 200 chars |
| Rate limits | 60 writes/min, 600 reads/min per actor; 10 publishes/min per page |
| List page size | 50 default, 200 max |

All configurable (`limits.*`, §18.2).

### D19. Provenance privacy

- **Recommendation**: by default the CLI sends `host` as a salted hash (stable per machine, not reversible), `cwd` relative to the git root (or basename), `source` relative to cwd, git remote without credentials; `--provenance full` sends raw values; `--provenance none` sends only `client` and `agent`.
- Why: provenance is visible to page managers; raw home-directory paths and hostnames leak more than needed.

### D21. Handoff targeting

- **Recommendation**: a handoff targets the live version's author and, if known, the agent session that published it. That session's `watch` gets first claim; after 2 minutes unclaimed, any `watch` by the same user may claim it. Claims expire after 10 minutes without a `working` update; pending handoffs expire after 7 days.
- Why: the authoring session has the context; but sessions end, and feedback shouldn't be stuck.
- **Contract** (the second v0.2 contract, D36):
  - **Routes**: `POST /comments/{id}/handoffs`, `GET /handoffs` (`role=target|requested`), `GET /handoffs/{id}`, `POST /handoffs/watch`, `POST /handoffs/{id}/{claim,working,done,failed}`. Threads are root comments, so handoffs hang off `/comments` rather than a `/threads` path. Watch is a POST because it claims; `:watch` in a path is awkward for routers.
  - **Permissions** (`core/permissions.ts`): `handoffDenial` (create: `canEdit`'s rule, tokens need `comment` instead of `write`) and `handoffClaimDenial` (claim and update: the target user, who can still read the page; tokens need `comment`). Browser sessions may claim too; the reader does not offer it.
  - **States and timing** (`core/handoffs.ts`): every `working` renews the 10-minute claim, so `working` handoffs lapse too, not only `claimed` ones; a lapsed claim is `pending` again. Only the token holding the claim may update it. Expiry is computed on read (`effectiveState`); events are written only for stored changes.
  - **One unfinished handoff per thread** (`handoffs_open` partial unique index; `409 handoff_open`). Handing off a resolved thread is `409 thread_resolved`.
  - **Payloads**: `HandoffEventData` carries ids and the target, never notes; `GET /events` delivers `handoff.*` to the target and the requester.
  - Not in v0.2: cancelling a handoff (it can fail or expire), and handoffs to someone other than the live version's author.
- Status: **decided** (#110).

### D22. Review-server notes and publishing

- **Decision**: notes stay local unless asked. `awiki publish <file> --with-review-notes` posts the open threads of the file's review as comments on the new version, with their anchors and replies. Resolved and deleted notes stay behind.
  - They are posted by the person who publishes. What the agent wrote starts with "Agent:", because a comment has one author and it isn't the agent.
  - The CLI remembers which note became which comment (state directory, per file and page), so publishing again posts only new notes, and a run that stopped halfway can be repeated.
- Why: a review is a conversation before publishing; most of it is settled by then. The rest is worth keeping when others will read the page.
- Status: **decided** (#133). Answers Q5.

### D26. Grants and team spaces move into v0.1

- Status: **decided** (#25): `api/openapi.yaml` has the grant and space-member routes, and the README roadmap is updated.

- Context: the README roadmap puts grants and spaces in v0.3.
- **Recommendation**: v0.1 includes per-page user grants and team-space creation (membership management via CLI by space admins); share links, access requests and folders stay in v0.3. Update the README roadmap in the PR that adopts this.
- Why: without grants, the only way to share a private page is to make it internal or public, which defeats the point of private; grants are one table and three routes.

### D30. Accounts: invites, password change, signed-in browsers

- Context: v0.1 has one account, the bootstrap admin. The account center and invite sign-up in the reviewed UI design need people to join, change their password and see where they are signed in. §18.2 already sets `signup = invite` as the default; nothing defined an invite.
- **Recommendation**:
  - **Invites.** Deployment admins create single-use links with a role (`member` default, `visitor`, `admin`), a lifetime of 1–30 days (default 7) and an optional note. The link is `<public_url>/invite#<code>`: the 32-byte code sits in the fragment so it never reaches logs or `Referer`, and is stored only as its sha256 (`invites` table, `inv_` ids). Checking and accepting take the code in a POST body, are rate-limited like sign-in, and answer the same `404` for unknown, used, expired and revoked codes. Accepting creates the user and their personal space, and signs a browser in.
  - **Handles are chosen by the invitee** and never change (D2). A taken handle is `409 conflict`, `reason: "handle_taken"`.
  - **Account passwords are at least 12 characters** (page passwords keep their own 8-character minimum). Changing one needs the current password and ends the user's other browser sessions; API tokens stay, since they are revoked separately.
  - **Signed-in browsers.** `GET /me/sessions` lists sessions with `last_seen_at` (new column, written at most once a minute) so people can end one, or all but the current one.
  - **Profile.** Only the display name is editable (`PATCH /me/profile`).
  - **CLI parity (hard rule 1):** `awiki invite create|ls|revoke|accept`, `awiki password`, `awiki sessions ls|revoke`, `awiki profile set --name`.
  - **Not in this decision:** admin user management (disable a user, reset someone's password). It needs its own design; until then an admin can revoke invites but not remove accounts.
- Why: an invite-only deployment with no invites can't grow beyond its admin, and a shared admin password is worse than any of the above.
- Status: **decided** (contract #63, implementation #72).

### D31. Folders move into v0.1

- Context: §12.8 planned folders for v0.3. The home page (#60) lists pages by space only, and people asked for folders as soon as there were more than a few pages.
- **Recommendation**:
  - **Schema as designed in §6** (`folders`, `folder_items`, migration `0005_folders`), with the D14 partial index for top-level names.
  - **Rules from §12.8, unchanged:** a folder belongs to a space and nests at most 3 levels; names are 1–24 characters without `/`; folders never change who can open a page.
  - **Who can do what.** Creating, renaming, moving and deleting folders, and adding or removing pages, all need `canCreateIn` on the folder's space (own personal space, or editor/admin of a team space). Adding a page also needs `canRead` on it; an unreadable page is `404`. Seeing a space's folders needs a role in it (personal space: its owner) or deployment admin. No new permission predicate.
  - **Listing a folder** is `GET /pages?folder=fd_…`: the same permission filter as every page list, applied before pagination (hard rule 6). Only direct members; subfolders are listed separately.
  - **Deleting a folder** removes its subfolders and listings, never pages.
  - **Sibling names compare without case** ("Reports" and "reports" clash), so a path typed in any case finds one folder. The database's unique index is the case-sensitive backstop.
  - **Paths, not ids, in the CLI**: `awiki folder ls|mkdir|add|remove|mv|rm "<a/b/c>" [--space s]`, `awiki publish <file> --folder "<path>"`. The API takes ids; the CLI resolves paths through `GET /spaces/{space}/folders`.
- Why: folders are the main way people asked to find their own pages; the design was already settled, only the milestone moves.
- Status: **decided** (contract #68, implementation #74).

### D32. Comments: threads, anchors and reactions first; handoffs next

- Context: §11 designs comments and the agent loop for v0.2. People reviewing pages asked for highlight-and-comment first; handoffs (§11.5) and `awiki watch` (§11.6) build on comments but add a state machine, long polling and claim rules.
- **Recommendation**:
  - **This contract:** `comments` and `reactions` (migration `0006_comments`), the routes in §9's v0.2 row for comments, resolve/reopen and reactions, and `canComment` / `commentDenial` in `core/permissions.ts` as §12.4 defines it (read + signed-in user + `display.comments = on` + the token's `comment` scope).
  - **Handoffs, watch and page events (SSE) get their own contract** right after, so this one can be reviewed and built on its own.
  - **Replies carry no anchor or state.** The table enforces `state` only on roots (`CHECK ((parent_id IS NULL) = (state IS NOT NULL))`).
  - **Reactions are a fixed set of names** (`+1`, `-1`, `heart`, `tada`, `laugh`, `confused`, `eyes`, `rocket`, `check`), not free emoji. That keeps them URL-safe in `PUT /comments/{id}/reactions/{name}` and comparable across clients. The reader draws them as emoji.
  - **Anchors are validated by shape** (OpenAPI `Anchor`, ≤ 4 KiB). The server never re-anchors; the reader does that against the real DOM (§11.3, D17).
  - **Who does what** (§11.1): `canComment` to comment, reply and react; the author edits; the author or `canManage` deletes (soft); the thread author or `canEdit` resolves and reopens.
  - **Untrusted** (hard rule 8): the CLI and MCP wrap bodies, quotes and names with `core/untrusted.ts` when handing them to an agent.
- Why: highlight comments are the review loop people use most; the handoff machinery can follow without blocking it.
- Status: **decided** (contract #67, implementation #76). Handoffs, watch and SSE are milestone v0.2 (D36).

### D33. Profile pictures

- Context: the account center needs a picture; D30 left only the display name editable.
- **Recommendation**:
  - `users.avatar_sha256` points at a blob (`0007_avatars`), stored like page bodies. NULL means the reader draws initials on a colour picked from the handle.
  - Upload is the raw image to `PUT /me/avatar`: PNG, JPEG or WebP by magic bytes, ≤ 1 MiB. **No SVG** (it can carry script). The browser crops and scales to 256×256 before sending, so the server needs no image library (no new dependency).
  - Served from `GET /users/{user}/avatar` to signed-in users only, with `nosniff` and `default-src 'none'`. `UserRef.avatar_url` includes a version so it can be cached.
  - CLI: `awiki profile set --avatar <file>` / `--no-avatar`.
- Status: **decided** (#147).

### D34. Shared with me and Trash on the page list

- Context: the reviewed home design has "Shared with me" and "Trash" views. Delete and restore exist (§7.8), and `readableWhere({ includeDeleted })` already defines a trash (`canSeeInTrash`), but no route lists either.
- **Recommendation**:
  - Two flags on `GET /pages`, not new routes, so they combine with `space`, `kind`, `owner`, `folder` and `q` and keep one filtered, paginated query (hard rule 6).
  - `shared=true`: pages with a user grant to the caller that the caller does not own. Pages readable through space membership or `internal` visibility are not "shared with me"; they are in the space views.
  - `trash=true`: deleted pages only, as `canSeeInTrash` (could manage it, token can read, token's space), sorted by `deleted_at` descending. `Page.purge_at` is `deleted_at + 30 days` (§18.4), so clients don't hard-code the window. Signed-out callers get an empty list.
  - CLI: `awiki list --shared`, `awiki list --trash`. The reader's "Move to trash" and "Restore" use the existing routes (`awiki delete`, `awiki restore`).
- Status: **decided** (#79).

### D35. Space settings and space pictures

- Context: team spaces have routes in the contract (D26) but no way to rename one or change its default visibility, and the reviewed design adds a settings page. People also want a picture per space, like profile pictures (D33).
- **Recommendation**:
  - `PATCH /spaces/{space}` changes `title` and `default_visibility`. Space admins (and deployment admins) only. A personal space's title follows its owner's display name (D30), so only `default_visibility` can change there. Names never change (D2).
  - Team spaces get a picture: `spaces.avatar_sha256` (`0008_space_avatars`), `PUT/DELETE /spaces/{space}/avatar` for space admins, with D33's rules (PNG/JPEG/WebP by magic bytes, ≤ 1 MiB, no SVG, the browser crops to 256×256). It is served from `GET /spaces/{space}/avatar` to whoever can see the space.
  - A personal space has no picture of its own: `Space.avatar_url` is its owner's profile picture, so changing the profile picture changes both.
  - Someone who can see a space but isn't its admin gets `403` on these writes. Someone who can't see it gets `404`, as for `GET /spaces/{space}`.
  - CLI: `awiki space set <name> [--title] [--default-visibility] [--avatar <file> | --no-avatar]`.
- Status: **decided** (#82).

## Search and later features


### D36. v0.2 scope and the choices made when planning it

- Context: v0.1 shipped more than §21 planned: accounts and invites (D30), folders (D31), text-anchored comments with threads and reactions (D32), profile and space pictures (D33, D35), shared-with-me and trash (D34), space settings (D35). v0.2 is planned from what is left of the review loop (§20.2), as the issues in milestone v0.2.
- **Decisions**:
  - **Two contracts.** Page events, my events and subscriptions come first; handoffs and watch follow, so SSE and live reload can start before the handoff state machine is settled.
  - **Handoff token scope.** Claiming and updating a handoff needs a token with the `comment` scope (and being the handoff's target user). `handoff done --version` only links a version already published with `write`.
  - **No job runner yet.** Handoff expiry (claims after 10 minutes, pending handoffs after 7 days) is computed when handoffs are read; §4.5's job queue waits until something needs it.
  - **One server instance.** v0.2 streams and long polls wake up in process. Several instances (Postgres LISTEN/NOTIFY) stay in v0.5 (§20.5).
  - **MCP stays in v0.4** (§17.3); in v0.2 agents learn the CLI from the skill pack.
- Status: **decided** (#91).

### D37. Event streams and subscriptions

- Context: §15.1 defines the outbox and §15.2 two SSE streams; the v0.2 review loop (live reload, `awiki watch`) needs both, with rules for what "relevant to me" means and how the outbox stays private (hard rule 9). This is the first of the two v0.2 contracts (D36).
- **Decisions**:
  - **Routes**: `GET /events` (signed-in), `GET /pages/{id}/events` (`canRead`), `GET|PUT|DELETE /pages/{id}/subscription`. Both streams answer `text/event-stream`, or one JSON page (`{ items, last_seq }`) with `Accept: application/json` for clients that poll.
  - **Resume** with `Last-Event-ID` or `?after=<seq>`; a stream without either starts at the newest event. Filter with `?types=` (`comment.*` matches a group). Keep-alive comment every 25 s.
  - **Payloads are ids and metadata only**, never bodies and never titles (§15.1 allowed titles for readers; leaving them out means no delivery path can leak one). A version `note` is kept and marked untrusted for agents. Event types: `page.created|published|updated|deleted|restored`, `comment.created|edited|deleted` (with `thread`, `parent`, `mentions`), `thread.resolved|reopened`, `reaction.added|removed` (with `thread`). Grant changes stay `page.updated` with `changed: ["grants"]`.
  - **Relevant to me** (`GET /events`): pages I own or subscribe to, threads I started or replied in, events whose `mentions` name me; never events I caused. Handoff events join with the handoffs contract.
  - **Permission at delivery, not at write.** Each event is delivered only if the receiver can read the page then (`canRead`; for a deleted page `canManage`, since only managers can restore it). Streams re-check access every 60 s and end with `stream.closed` when it is lost.
  - **Subscriptions** (`0009_subscriptions`) are a plain `(user, page)` row; the per-type `events` column of the §6 draft is dropped, since `?types=` filters streams. Following needs `canRead`; tokens need only `read`, because it changes nothing but my own stream. Unfollowing always succeeds.
  - **Tokens** read both streams with the `read` scope.
- Why: the reader and agents get the same feed, and an event never says more than the receiver could already read.
- Status: **decided** (#92).
### D38. Share links and access requests

- Context: v0.3 adds both (§12.5, §12.10, §20.3 acceptance item 3). §12.9 says a request for access "reveals nothing but the id they already have", and private pages must stay private (hard rule 9). Contract issue #120.
- **Decisions**:
  - **Share links** (`0011_sharing`): created, listed and revoked by those who pass `canManage(…, "share")`. `scope` read or edit (default read), `max_uses` 1–100 (default 1), `expires_in_days` 1–30 (default 7), an optional note for managers. The secret is 32 random bytes in the URL fragment (`<public_url>/share#<secret>`), stored as sha256, sent to `POST /share-links/redeem` in the body: the same pattern as invites (D30), and why redeem isn't `/share-links/:secret/redeem` as §9.6 first had it.
  - **Redeeming** needs a signed-in user (`redeemDenial`): visitors may, so a link is how outsiders get one page. It creates a grant or raises read to edit, never lowers one; if the caller already has that access no use is counted (`granted: false`). Every dead case (unknown, revoked, used up, expired, deleted page, token for another space) is one `404`. Uses are counted with a compare-and-set, so concurrent redemptions can't exceed `max_uses`. Revoking a link leaves the grants it made.
  - **Access requests** need a signed-in user (`canRequestAccess`), and always answer `202 { state: "pending" }` with no id, whether or not the page exists, is deleted or is readable; a request is stored only when there is a page to ask about. The single exception is a caller who can already read the page and already has the asked access: `409 already_has_access`, which tells them nothing new. At most one pending request per page and requester; a repeat keeps the first.
  - **No requester-side list**, and **no event to the requester on rejection**: either would confirm that a page exists. The requester learns of approval from `access.decided` on their stream (they can read the page by then) or by opening it.
  - **Deciding** is `canManage(…, "share")`. Approval creates or raises a grant (`decided_scope`, default the asked scope, may differ) and emits `page.updated` with `changed: ["grants"]` (D37) and `access.decided`. Deciding twice is `409 access_request_decided`. `GET /access-requests` lists requests on pages the caller manages, filtered before pagination.
  - **Events**: `access.requested` and `access.decided` carry ids and scopes only, never the message. They are delivered to those who can manage the page, and `access.decided` also to the requester when approved.
  - **Messages are untrusted** (hard rule 8): the CLI and MCP wrap them; ≤ 500 chars.
  - **`accessLevel` / `coversScope`** in `core/permissions.ts` decide "already has access" from the user's base rights (owner, space role, grant, internal/public), not from token scopes, so a grant is never made for access the user already has. An unlocked password isn't such a right: it lapses after 24 hours, so someone who typed it can still redeem a link or ask for access.
- Why: links and requests both turn into ordinary grants, so `canRead`/`readableWhere` don't change; and nothing a requester sees depends on a page they can't read.
- Status: **decided** (#120).

### D16. CJK tokenisation; embeddings off by default

- Context: the first recommendation was FTS5 `trigram` on SQLite and `pg_trgm` on Postgres. Trigrams can't find a two-character word, which is the most common length in Chinese (§20.3 item 2), and `pg_trgm` is an extension that a restricted role on a shared Supabase project can't create (D29).
- **Decisions**:
  - **We split the text, the engine only stores it.** `core/search-terms.ts` turns text into space-separated ASCII tokens: a word is one token (lower case, accents removed); a run of Chinese, Japanese, Korean or other text without spaces becomes overlapping pairs of characters plus its last character. SQLite indexes them with FTS5 (`ascii` tokenizer), Postgres with a GIN index on `to_tsvector('simple', terms)`. Both engines then match alike, with no extension and no dependence on the database's locale.
  - **Queries use the same function.** A word matches from its start; a run of two or more characters matches as a phrase of pairs, so exactly as a substring; a single character matches as the start of a pair. The same offsets give the highlights.
  - **Embeddings default to `none`.** Search and related pages work fully without them.
- Why: one tokenizer that we can test beats two engine-specific ones that behave differently.
- Status: **decided** (#124).

### D39. Search, related pages and page links

- Context: §13.2–§13.4 and §15.6 describe search, related pages and links; this is the contract for them (#124). Hard rules 6 and 9 say an unreadable page must not be returned, counted or hinted at.
- **Decisions**:
  - **No job queue.** `search_pages` records which version, slug and indexer revision a page was indexed with. A background pass indexes every live page where that differs, woken by writes and at start. That covers new pages, renames, upgrades and crashes in one way, and publishing doesn't wait for it. §4.5's queue still waits for something that needs it.
  - **What is indexed**: the live version only, in chunks split at headings and then by size, plus one chunk for the title and slug. Deleting a page or changing who can read it touches nothing in the index: each query filters by `readableWhere`.
  - **A page must contain every word of the query**, not necessarily in one section; the body group shows the section that matches best.
  - **Ranking uses readable pages only.** How rare a word is gets counted over the pages the caller can read, from the words in each section alone; the engines' own statistics (`bm25`) cover every page and would let someone probe for words in private ones through the order of results. No scores are returned.
  - **Groups instead of pages of results**: `title`, `body` and `semantic`, each with up to `limit` (50) pages and `more`. No cursor: past 50, a narrower query serves better. `semantic` is null without an embeddings provider; its storage comes with that work (#134).
  - **Related pages** list a page only for a link between the two, the same outside link, shared uncommon words, or a shared folder the caller can see; the same owner or space only raises the score. Every item says why.
  - **Page links** are `{ rel, url }`, http(s) only, at most 20, each URL once. They belong to the page, not to a version, and need `canEdit`. `GET /pages?link=<url>` finds the pages for an issue. They change nothing about access and nothing fetches them.
- Why: the index is a cache that can be rebuilt from versions at any time, and access is decided in one place.
- Status: **decided** (#124).

### D40. Notifications

- Context: §15.4 lists what people are told about. The outbox (D37) already has almost all of it, but never says who was given access, and it is a stream, not a list with a read state.
- **Decisions**:
  - **Worked out when asked, not stored.** `GET /notifications` reads the outbox and the `grants` table backwards and keeps what concerns me and what I can read now. A stored copy would outlive the access it was made with (hard rule 9), and would need filling in for every reader on every write.
  - **One time says what has been seen** (`users.notifications_read_at`, `0013_notifications`): everything up to it is read. There is no read state per item; the bell marks the list as seen when it is opened, like most people expect of one. The mark never goes back, and callers pass the newest time they showed.
  - **Kinds**: `mention`, `reply`, `comment`, `resolved`, `handoff`, `handoff_result`, `published`, `shared`, `access_request`. One event gives one notification, of the first kind that fits. Nothing I did myself is listed.
  - **`shared` comes from `grants`**, not from an event: `page.updated` with `changed: ["grants"]` doesn't say who got access, and must not, since every reader of the page receives it. An approved access request and a redeemed share link (D38) end in a grant, so they show as `shared` too.
  - **Handoffs**: `handoff` when my agent is the target, `handoff_result` when one I asked for is done or failed; the steps between stay in the event stream.
  - **Reactions are left out**, instead of §15.4's daily batches: they are shown on the comment, and a list that has to be read should hold only what may need an answer.
  - **90 days**, newest first, with the usual cursor. `unread` counts to 100.
  - **Excerpts** are at most 200 characters, read from the comment as it is now, so an edit shows and a deleted comment disappears. Untrusted for agents (hard rule 8).
- Why: nothing new can leak, because nothing is copied; and the write path doesn't change.
- Status: **decided** (#129).

### D41. Semantic search: storage, provider and privacy

- Context: §13.2 planned embeddings in `sqlite-vec` / `pgvector`. One is a native module to ship for every platform, the other an extension that a restricted role on a shared Supabase project can't create (D29). Search must stay whole without either (§20.3 item 4).
- **Decisions**:
  - **Vectors are plain bytes in our own table** (`0014_page_vectors`), one row per page, and are compared in the server process. One byte per dimension, scaled to the vector's largest value: 512 dimensions of 50,000 sections are 25 MB in memory, and comparing them all takes tens of milliseconds. Past that size a vector index is worth its cost; that is a later decision.
  - **Provider**: any server with OpenAI's `POST /embeddings` shape, hosted or local (Ollama, llama.cpp, vLLM). `AWIKI_EMBEDDINGS=openai-compatible:<base url>:<model>`, the key in `AWIKI_EMBEDDINGS_KEY` (env only), `embeddings_dims` (default 512; `0` for a model that can't shorten its vectors) and `embeddings_min` (default 0.3), the least similarity that counts, because every model has its own scale.
  - **It sends page text away.** With a hosted provider, the text of every page, private ones included, and every search query go to that provider. So it is off by default, the server says at start where text goes, and `docs/deploy/semantic-search.md` says so first. Titles and text only: no names, ids or addresses.
  - **Only sections that changed are sent again**, found by hash. A page's vectors are replaced as a whole with its next version, so nothing of old text stays.
  - **A provider that fails never breaks search.** Indexing tries again later; a query that isn't embedded within 3 s returns an empty `semantic` group next to the keyword results.
  - **Access** is the same as for keyword search: only vectors of pages in the caller's scope are compared (D39).
- Why: no new dependency, the same code on both engines, and an operator who can point it at a model on their own machine.
- Status: **decided** (#147).

### D42. Renditions: a render job, computed on read until it has run

- Context: Q4 asked whether the rendition (§13.1) should be computed while publishing or by a job. Until the jobs worker (#155) it was computed on every read (`routes/versions.ts`).
- **Decisions**:
  - **A `render` job, not the publish request.** Every new version schedules `render:<version id>` in the transaction that creates it (`appendVersion`), so the job exists exactly when the version does; scheduling it again does nothing (§4.5). Publishing does no rendering.
  - **The job stores** the Markdown and the extracted data as blobs and writes the `renditions` row (`renderer` = `core@<version>+r<RENDITION_REVISION>`, title, checks; the revision is bumped whenever the output of `renderPage` changes, and a test on the fixtures enforces it). A version that has a row is left alone, and the insert does nothing on conflict, so a retry or two racing attempts leave one row with the same content. The signal is checked before every write and again inside the transaction; an attempt aborted before it commits leaves no row.
  - **Reads use the stored copy when there is one for the running renderer**, and otherwise compute the rendition as before, without storing it; so does a stored copy that can't be read (a missing or corrupt blob, a storage error), which is logged without naming the page. The response is the same either way, so callers can't tell, and a slow or failed job only costs time. `/rendition` and `/diff?mode=markdown` read this way.
  - Not in this step: re-rendering stored copies when the renderer changes (the backfill of §13.1; their reads compute in the meantime), and the search indexer, which still renders the live version itself.
- Why: publishing stays as fast as it is, nobody waits for a job, and the cache needs no invalidation within one renderer revision because versions are immutable (§8.6); a new revision recomputes on read.
- Status: **decided** (2026-12-25, #157). Answers Q4.

### D43. Mermaid diagrams: drawn by the server with Pele

- Context: §14.2 planned to draw Mermaid at publish time "in a worker with a Mermaid build". Mermaid itself needs a real DOM to measure text, so that build would have needed Chromium, which many small deployments don't have.
- **Decisions**:
  - **[Pele](https://github.com/obsidianmd/pele)** (MIT, no dependencies) draws the diagrams. It takes Mermaid syntax, needs no DOM, and measures text with a built-in table. Its layout differs from Mermaid's, we give it the reader's colours, and Mermaid's own themes (`%%{init: {"theme": …}}%%`) are ignored.
  - **Drawn when served, not written into the body.** Bodies stay what the author sent (hard rule 5), and a newer Pele improves old pages too. Drawings are cached in memory by diagram source; the render job (D42) draws a new version's diagrams, so the first reader usually finds them ready.
  - **In a worker thread** that is stopped when one diagram takes more than 3 seconds, because diagram source is untrusted and the server has one event loop.
  - **`invalid_diagram`** is a rendition check, not a publish error: a report with one broken diagram is still worth publishing. The message gives the diagram's number and line, never its text.
  - **A page that brings its own Mermaid is left alone**, so no existing page changes its look.
- Why: diagrams work on every deployment, with no script in the page and nothing for readers to download.
- Status: **proposed**.

### D44. Assets: who can see one, and how a page shows it

- Context: §14.1 let the content origin serve an asset "if it belongs to the page in the pass, or to no page and is owned by the page owner". That breaks a page that reuses another page's image, and lets an editor show the owner's unattached uploads by guessing ids.
- **Decisions**:
  - **`version_assets`** is written when a version is published: the assets its body names that the publisher can read. The content origin serves those and nothing else. The publisher could have uploaded the same bytes again, so this gives no one more than they had. An asset an earlier version of the page already uses stays usable by the page's other editors.
  - **An asset uploaded before its page exists** belongs to nobody but its owner, and moves to the page when its owner publishes one that uses it. The CLI needs this to take large inline images out of a new page.
  - **Raw body, not multipart**, as for avatars: one file per request, metadata in the query.
  - **Same bytes, same page → same asset.** Retries need no idempotency key, and publishing an unchanged file with inline images gives the same body again, so the unchanged check (§7.7) still works.
  - **Unknown assets don't block publishing**; they come back as `missing_assets`.
  - **Quota per space**, counting assets that aren't deleted. Page bodies don't count.
  - **No upload in the reader** for page assets: after an upload the page's source still has to change, which is the agent's work. Rule 1 (CLI parity) isn't affected.
- Status: **proposed**.

### D45. App pages: files by hash, and who may name one

- Context: §14.4 publishes a build as a manifest of hashes, so that only changed files are uploaded. If the server accepted any hash it has, someone who knows or guesses the hash of a file they can't read could publish it on their own page, and `blobs:check` would tell anyone whether a file exists on the server.
- **Decisions**:
  - **A hash gives access only to what the caller could already use**: files they uploaded themselves in the last 7 days (`blob_uploads`), and files of earlier versions of the page they are publishing. `POST /blobs:check` answers by the same rule, so the second publish of a build uploads only what changed. The price is one more upload when an older file goes to another page.
  - **`version_files`** lists each version's blobs, for quotas, `awiki server verify` and that check. The manifest stays the version's body, written in one canonical form, so hashes, diffs and the unchanged check (§7.7) work as for any page.
  - **`manifest` is its own field** next to `content`, not JSON inside a string.
  - **Types come from file names**, not from the client or the bytes: a script has to be served as a script. Nothing is gained by lying about one, since pages may run scripts anyway and only inside the sandbox.
  - **App files are served with `Access-Control-Allow-Origin: *`.** The sandbox has an opaque origin, and module scripts and fonts need it. The pass in the address is what gives access.
  - **Builds that use addresses from the root** (`/assets/app.js`, Vite's default) are helped where it is safe: such addresses in HTML and CSS are made relative when they name a file of the app. Scripts are left alone, and the CLI suggests `--base=./`.
  - **Quota**: an app's files count against its space together with assets, each file once however many versions have it.
- Status: **proposed**.

### D46. MCP server without an SDK

- Context: §17.3 wants an MCP server over stdio. MCP's July 2026 revision dropped the `initialize` handshake, and clients of both kinds are in use. The official TypeScript SDK handles both; its server package brings `zod` and the OpenTelemetry API, and the 1.x one a dozen more.
- **Decisions**:
  - **Written by hand** (`packages/cli/src/mcp/server.ts`): newline-delimited JSON-RPC with six methods, for a server that only has tools. If we ever serve MCP over HTTP, with its sign-in rules, we take the SDK.
  - **A tool is a command.** The call becomes a command line and runs through `run()` in the same process. So there is one implementation, and MCP can't be allowed more than the CLI.
  - **Tool failures are results** (`isError`), protocol mistakes are JSON-RPC errors, as MCP asks.
- Status: **proposed**.

### D47. Headless Chromium: how it is run and what it may reach

- Context: PDFs, covers and the text of apps need a browser on the server. It runs pages written by anyone who can publish, inside the server's network, so a page could try to reach what readers can't: the database, a cloud metadata address, the wiki's own API.
- **Decisions**:
  - **DevTools protocol over a pipe, no library.** Puppeteer and Playwright are large and pull in a browser of their own; we need about ten commands (`packages/server/src/browser/`). The operator installs Chromium.
  - **The browser has no network.** Names resolve to nothing, and every request is intercepted and answered by the server: the content origin by calling the content app in-process, `https:` through a fetch that checks the address it connects to. It also means the server needn't be able to reach its own public URL.
  - **Not a job API.** `POST /pages/:id/pdf` can be repeated and says `pending`, `ready` or `failed`; readers never see job ids.
  - **Exports in their own table**, not as assets: they are derived, belong to a version, and shouldn't use up a quota.
  - **Not in the default Docker image** (it adds about 400 MB); `--build-arg CHROMIUM=1` builds one with it.
- Status: **proposed**.

### D48. Pictures of what a comment is about come from the server's browser

- Context: an agent that reads "this bar looks wrong" on an area of a chart needs to see the area. §11.2 planned a `crop` in the anchor: an asset the reader uploads with the comment. The page runs in a frame with an opaque origin, so neither the shell nor the bridge can read its pixels; only the area of an image that is an asset could be cropped that way, and people who may only comment would need to upload to someone else's page.
- **Decisions**:
  - **The server makes the picture from the anchor**, with the browser it already has for PDFs (D47). It works for elements, images from anywhere and slides, for comments made by agents too, and nothing has to be sent with the comment.
  - **On request, once.** Most threads are read as text. The picture shows the version the comment was made on, so it never goes stale; it is kept in `version_exports` as `crop:<comment>`.
  - **The anchor stays as it was**: no `crop` field.
  - **Without Chromium** the CLI saves the whole image when it is an asset, and the area is in the anchor as before.
- Status: **proposed**.

### D49. Presenting happens in the page's own frame, and the shell drives it

- Context: decks are ordinary HTML in a sandboxed frame. A presenter needs full screen, notes for the speaker, a second window and comments, without a slide framework and without trusting the page.
- **Decisions**:
  - **The page isn't rebuilt or copied.** The bridge puts one section on top with a fixed position and a scale, by two attributes and one style element, and takes them away again. The author's CSS, fonts and scripts go on working.
  - **The shell goes full screen, not the frame**, so the bar and the comment box stay reachable and the frame needs no new permission.
  - **The speaker's window is the same page** with `?speaker`. The two talk over a `BroadcastChannel` of the app origin, which the sandboxed page can't reach. The show leads: a speaker's window that opens late asks where it is. Tabs that only read a deck aren't tied together.
  - **Small slides are the page again**, in frames as contained as the reader's, loaded when they come into view. There is no job that renders thumbnails.
  - **Notes are visible to every reader.** They are in the HTML; hiding them in the shell would only look private.
  - **Picking a part of the page** uses the same frame: while it is on, the bridge catches the clicks and only describes what was picked.
- Status: **proposed**.

### D23. Groups later

- **Recommendation**: no groups in v0.x; grants are per user. A `groups` table with plugin-provided membership (e.g. chat groups, IdP groups) comes after v0.5.

### D24. App platform API after v0.4

- **Recommendation**: v0.4 apps are static (no data API). The `window.awiki` data API with declared capabilities and rule files is a separate milestone after v0.5, behind a deployment flag.
- Why: it is a small backend-as-a-service with its own security model; it shouldn't block the rest of v0.4.

## Deployment

### D29. Postgres deployments, Supabase included

- Context: agent-wiki is open source and will also be self-hosted on Supabase (managed Postgres plus Storage). On Supabase, tables in an exposed schema (by default `public`) get `SELECT`/`INSERT`/`UPDATE`/`DELETE` for `anon` and `authenticated`, so they are reachable through the Data API with the project's public anon key. The transaction-mode pooler supports neither prepared statements nor session state.
- **Recommendation**:
  - **Own schema.** Tables live in a dedicated schema (`awiki`, configurable), never `public` or any schema in Supabase's "Exposed schemas". The runner creates it and sets `search_path` for migrations; app queries use Kysely `withSchema(config.db.schema)`, which needs no session state.
  - **RLS on every table, no policies** (`0003_row_security.pg.sql`, adopted in #23). If the schema is ever exposed by mistake, the Data API sees no rows. The server connects as the table owner, which RLS doesn't restrict, so `core/permissions.ts` stays the only access check (hard rule 6). RLS is not a second permission model; we never write policies.
  - **Connections.** App queries may go through the transaction pooler with prepared statements off. Migrations and the outbox `LISTEN`/`NOTIFY` tailer (§15.1) use a direct or session-mode connection (`db.url` and optional `db.direct_url`).
  - **Blobs** go through the S3-compatible adapter (§6.2), which Supabase Storage accepts. Keep the bucket private: the content origin serves bodies, not Storage URLs.
  - **The server runs elsewhere.** Supabase supplies Postgres and Storage. The Node server (Hono, jobs, Chromium for PDF and app extraction) runs as a container on any host. Edge Functions are short-lived and don't fit it.
  - **Accounts stay in awiki's own tables.** Supabase Auth, if wanted, plugs in through the OIDC sign-in planned for v0.5.
  - **Nothing Supabase-specific in code.** Everything above is plain Postgres, so other managed Postgres services and self-run Postgres work the same. Supabase gets a deployment guide (§18), not a code path.
- Why: a self-hoster following the Supabase quick start would otherwise expose password and token hashes through the Data API. Dedicated schema plus RLS costs one migration and one config key.
- Also note: Supabase's table editor shows `BIGINT` ms timestamps (D27) as numbers. We accept that for portability.
- Status: **decided**. RLS in #23; own schema, `withSchema` and the direct URL for migrations in #17 and #37; the S3 adapter for Supabase Storage in #48; `AWIKI_DATABASE_CA` for Supabase's private CA and the step-by-step guide in `docs/deploy/supabase.md` (#47).

