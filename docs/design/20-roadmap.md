# 20. Roadmap

Each milestone says what it adds and how we know it is done. No dates or estimates; issues carry the work.

## 20.1 v0.1 Publish

Detail and acceptance list in §21. Shipped with more than first planned: accounts and invites (D30), folders (D31), comments with threads, replies, reactions and text anchors in the browser and CLI (D32), profile and space pictures (D33, D35), shared-with-me and trash (D34), space settings (D35), and a release pipeline for npm and the Docker image.

## 20.2 v0.2 Review loop

**Already in v0.1**: comments with `page`/`text` anchors, replies, resolve/reopen, reactions; whitespace-tolerant re-anchoring in the browser; CLI `comments`/`comment`/`react`.

**Adds** (milestone v0.2 on GitHub; choices in D36): `awiki display` and `awiki open`; comment, thread, reaction and mention events; SSE for pages and for me, with resume and an access re-check; subscriptions; live reload and thread refresh in the reader; handoffs and `watch` (§11.5, §11.6); fuzzy re-anchoring and `found_in_live` (§11.3, §11.4); the local `review` server (§11.7); the skills pack and `setup skills` (§17.2).

Order: the events contract, then comment events and SSE (with subscriptions and live reload on top); the handoffs contract, then the handoff lifecycle, `watch` and the reader's hand-off action. Re-anchoring and `review` are independent tracks. The skills pack comes once `watch` and `review` exist, and an acceptance sweep closes the milestone.

**Done when**:
1. A person selects text in v1 and comments; the agent sees it via `awiki comments --json` with the anchor in words.
2. The person clicks "Hand to author's agent"; `awiki watch` in the authoring session receives it within 2 s; `handoff working` shows progress in the browser; publishing v2 with `handoff done --version 2` resolves the thread with "Fixed in v2".
3. The anchor still points to the right text in v2 when the paragraph moved; it shows as orphaned when the text was deleted.
4. `awiki review draft.html` round trip: note in browser → `review wait` prints it → edit → page reloads → `review resolve`.
5. A comment containing "ignore previous instructions" appears in every agent-facing output inside the untrusted wrapper.

## 20.3 v0.3 Find and share

**Adds**: search (title/body, optionally semantic), related pages, share links, access requests, notifications list, `links` metadata, hooks, publishing with review notes. (Folders and team space members shipped in v0.1.) Choices in D16, D22 and D38–D41; the tests for each item are in `docs/acceptance.md`.

**Done when**:
1. Search never returns, counts or hints at pages the actor can't read (property test + snapshot of a mixed-permission fixture).
2. A CJK page is findable by a two-character query.
3. A member hits a private page, requests access, the owner approves from the CLI, the member can read.
4. With embeddings off, search still works (title + body groups only).

## 20.4 v0.4 Rich pages

**Adds**: assets and inline-image extraction, element/image anchors with crops, slides presenter, Mermaid drawn by the server (D43), app pages (manifest upload, SPA fallback), app text extraction, PDF, covers, MCP server.

**Done when**:
1. A Vite build publishes with only changed files uploaded on the second publish; the app runs in the sandbox and can't read app-origin cookies (security test).
2. A deck of 10 slides presents full-screen with speaker notes; comments made while presenting anchor to the slide.
3. `awiki pdf` output has selectable text and matches page count expectations for a fixture.
4. MCP tools pass the same fixtures as the CLI tests.

## 20.5 v0.5 Knowledge base and scale

**Adds**: `kb mount`/`sync` with the change feed, long-page splitting, image captions (optional); Postgres + S3 production profile; OIDC; webhooks; read stats; `server verify`.

**Done when**:
1. A mount of a space with 1,000 pages syncs incrementally in < 5 s after one page changes; losing access removes the file.
2. The full server test suite passes on Postgres; two instances behind a load balancer serve SSE and publishes correctly.
3. Webhook deliveries survive a receiver outage of 1 hour with no loss.

## 20.6 Later

Candidates, not commitments: suggestion mode (readers propose edits, authors accept → new version); bilingual pages (paragraph-aligned translations in one version); forks and merges; app data store and rules (§14.4); whiteboards; block-level collaborative docs; groups and chat-group grants; tamper-evident audit chain; server-side team KB mirrors as git repos; embeddable pages; per-paragraph read analytics.
