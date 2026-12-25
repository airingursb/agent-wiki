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

# v0.2 acceptance: the review loop

The five done-when items of design §20.2, and the tests that check them. All run in CI.

| # | Checks | Tests |
| --- | --- | --- |
| 1 | Select text in v1 and comment; the agent reads it with `awiki comments --json`, the anchor in words | `e2e/comments.spec.ts` (selecting, in a browser); `packages/cli/test/comment-commands.test.ts` (reading) |
| 2 | "Hand to author's agent"; `awiki watch` gets it within 2 s; `handoff working` shows in the browser; `handoff done --version 2` resolves the thread with "Fixed in v2" | `e2e/handoff.spec.ts` (browser and built CLI, timed); `packages/cli/test/handoff-commands.test.ts`; `packages/server/test/http/handoffs.test.ts` (claims, leases, expiry) |
| 3 | The anchor follows its text when the paragraph moves; deleted text shows as orphaned | `e2e/comments.spec.ts` (moved and edited in v2, deleted in v3); `packages/core/test/find-text.test.ts`; `packages/server/test/http/found-in-live.test.ts` |
| 4 | `awiki review draft.html`: note in the browser → `review wait` → edit → reload → `review resolve` | `e2e/review.spec.ts` (built CLI); `packages/server/test/review.test.ts` (keys, origins, ownership, restart) |
| 5 | "Ignore previous instructions" is inside the untrusted wrapper in every agent-facing output | `packages/cli/test/untrusted-sweep.test.ts` |

The guides that teach agents this loop are checked too: `packages/cli/test/setup-skills.test.ts` parses every command they show.

# v0.3 acceptance: find and share

The four done-when items of design §20.3, and the tests that check them. All run in CI.

| # | Checks | Tests |
| --- | --- | --- |
| 1 | Search never returns, counts or hints at pages the actor can't read | `packages/server/test/http/search.test.ts` (40 random pages, four people, both engines: each finds exactly what they can read, and results keep their order when the unreadable pages are removed); `related.test.ts`, `semantic.test.ts` and `notifications.test.ts` for the same rule elsewhere |
| 2 | A Chinese page is found by a two-character query | `packages/server/test/http/search.test.ts`; `e2e/search.spec.ts` (browser); `packages/core/test/search-terms.test.ts` |
| 3 | A member hits a private page, requests access, the owner approves from the CLI, the member can read | `packages/cli/test/sharing-e2e.test.ts` (request, approve and read from the CLI); `e2e/sharing.spec.ts` (the same from the browser, and a share link opened signed out); `packages/server/test/http/access-requests.test.ts` and `reader.test.ts` (every answer is the same whether or not the page exists) |
| 4 | With embeddings off, search works (title and body) | Every test in `search.test.ts` runs without a provider; `semantic.test.ts` checks that a failing one leaves keyword results alone |

The untrusted-text sweep (§16.4) covers `search`, `related`, `link`, `list --link`, `notifications`, `access pending`, `access decide` and `share-link ls`.
