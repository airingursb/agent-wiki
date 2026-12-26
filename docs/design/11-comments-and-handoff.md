# 11. Comments and the agent loop

## 11.1 Threads

A **thread** is a root comment with an anchor (§11.2) plus replies. Only roots carry anchor and state.

Comments, anchors and reactions are contracted in D32 (migration `0006_comments`, `api/openapi.yaml` › comments); handoffs and `watch` follow in their own contract.

| Action | Who | Effect |
| --- | --- | --- |
| Comment | `canComment` (§12.4) | New thread with anchor |
| Reply | `canComment` | Appends to the thread; `@handle` mentions notify (§15.4) |
| Edit own comment | author | `edited_at` set; history not kept in v0.x |
| Delete | author, or `canManage` | Soft delete; a deleted root keeps its replies, shown as "deleted" |
| Resolve / reopen | thread author, page editors | `state`, `resolved_by`, `resolved_note` |
| React | `canComment` | Toggle `(comment, user, name)`; names are a fixed set drawn as emoji (D32) |

Bodies are Markdown (≤ 10,000 chars), rendered with a safe subset (no raw HTML). Images in comments are assets (v0.4). In v0.1 the reader shows bodies as plain text (line breaks kept); the Markdown subset comes later.

## 11.2 Anchors

Anchors follow the W3C Web Annotation selectors so they are stable and tool-friendly. Stored as JSON on the root comment, with `anchor_version_id` = the version the reader was looking at.

```json
{ "type": "text",
  "quote": { "exact": "p99 latency dropped by 18%", "prefix": "Summary\n", "suffix": " after the cache" },
  "position": { "start": 1042, "end": 1068 },
  "heading": "Summary" }
```

| Type | Fields | Made by |
| --- | --- | --- |
| `page` | — | Comment on the whole page |
| `text` | `quote {exact, prefix, suffix}` (≤ 32 chars of context each), `position {start, end}` in the document's text content, `heading` (nearest heading) | Selecting text |
| `element` | `css` (a short unique selector), `text` (first 120 chars of the element's text), `tag`, `rect` as fractions of the document size, `heading` | Picking a part: a click on it (cards, table rows, sections) |
| `image` | `src` (asset id or URL), `rect {x, y, w, h}` as fractions of the image | Picking a part: a click on an image, or a drag over an area of it |
| `slide` | `index`, plus an optional nested anchor | Comment while presenting |

**Picking a part.** The crosshair in the comments panel turns it on: the page outlines what a click would take, and its own buttons and links don't react. A click takes the block around the pointer (a row rather than a cell, a paragraph rather than a word); Wider and Narrower go through what is around it; dragging on a picture marks an area and its corners can be moved. On phones a sheet at the bottom shows the part first. Picking never writes anything: the comment is written and posted in the shell (D11).

## 11.3 Re-anchoring across versions

When a page gets a new version, anchors made on older versions are resolved again **in the browser** by the bridge (§8.4), which has the real DOM:

1. `text`: exact match of `prefix+exact+suffix` → exact match of `exact` nearest to `position` → fuzzy match (bitap, ≤ 20% edits) of `exact` → **orphaned**.
2. `element`: `css` still matches and its text starts with `text` → match by `text` among elements of the same `tag` → orphaned.
3. `image`: same `src` present → orphaned otherwise.

Between the exact and the fuzzy match, a match of `exact` that ignores whitespace changes is tried. The fuzzy match (`core/find-text.ts`, shared by the bridge, the server and the CLI) takes the closest text within 20% edits; ties go to the one whose surroundings are unchanged, then to the nearest. A quote under 16 characters also needs unchanged text on one side, because one or two edits turn it into something else ("p95 ms" → "p99 ms"). Fuzzy search has a work budget per page; past it, threads show as orphaned in the reader and as unknown in the CLI. Text highlights use the CSS Custom Highlight API, so the author's DOM is never changed; element and image anchors get an outline. Agents make element anchors with `awiki comment --element <css>`.

Orphaned threads are listed under "No longer found in this version" with the quoted text, and a link to view them on their original version. Results are not written back (anchors stay as authored); the server computes a hint for the CLI from the live version's stored body (`comments --json` reports `found_in_live`: `true`, `false`, or `null` when it can't tell) (D17).

## 11.4 Reading comments as an agent

`awiki comments <page> --json` returns threads with:

- the anchor turned into words: `"on text \"p99 latency dropped by 18%\" under heading \"Summary\""`, `"on element <tr> \"eu | west 15\" under heading \"Numbers\""`, `"on region 40%×20% at (10%, 55%) of image ast_…"`;
- with `--images <dir>`: a picture of each commented element, image area or slide saved there, path included (below);
- `found_in_live`: whether it is still in the live version (§11.3);
- with `--file report.html`: for text, element and image anchors, the line range in the local source file that most likely contains it, as `source: { file, lines: { start, end } }`, or null;
- every body and quote wrapped as untrusted (§16.4).

**Pictures** (v0.4, D48): `POST /comments/:id/crop` makes one, the way PDFs are made (§14.5): the server's browser opens the version the comment was made on, finds the anchor by the rules of §11.3 (exact match only) and photographs it, with a little margin; an area of an image comes at the image's own resolution. `GET /comments/:id/crop` gives the PNG. It is made when someone asks for it, not when the comment is written. Without Chromium, `awiki comments --images` saves the whole image for comments on an asset, says so (`picture.part: "whole"`), and leaves out the others.

## 11.5 Handoffs

A **handoff** asks an agent to act on a thread. It is how feedback reaches the agent session that wrote the page (problem P4).

```mermaid
stateDiagram-v2
  [*] --> pending: reader clicks "Hand to author's agent"<br/>or awiki comment --handoff
  pending --> claimed: awiki watch picks it up
  claimed --> working: awiki handoff working
  working --> working: awiki handoff working (renews the claim)
  claimed --> done: awiki handoff done --version N
  working --> done: awiki handoff done --version N
  claimed --> failed: awiki handoff failed --note …
  working --> failed: awiki handoff failed --note …
  claimed --> pending: claim lapses (10 min without working)
  working --> pending: claim lapses (10 min without working)
  pending --> expired: 7 days after it was made
  done --> [*]
  failed --> [*]
  expired --> [*]
```

- **Routes** (`api/openapi.yaml`, tag `handoffs`): `POST /comments/:id/handoffs` creates one (a reply id hands off its thread); `GET /handoffs` lists mine; `GET /handoffs/:id`; `POST /handoffs/watch` waits and claims (§11.6); `POST /handoffs/:id/{claim,working,done,failed}`. Threads carry their latest handoff as `handoff`.
- **Who may create**: page editors (`handoffDenial` in `core/permissions.ts`), so random readers cannot drive someone's agent. Tokens need the `comment` scope, not `write` (D36). One unfinished handoff per thread (`409 handoff_open`); a resolved thread must be reopened first (`409 thread_resolved`).
- **Target**: the author of the live version (usually the page owner) as `target_user_id`, and `target_session` = `provenance.agent.session` of that version if present.
- **Who may claim**: the target user (`handoffClaimDenial`); tokens need `comment`. If `target_session` is set, only a watcher from that session may claim for the first 2 minutes (`409 handoff_reserved` with `until`); after that, any watcher of the target user (D21). Two watchers never get the same handoff: the claim is one conditional `UPDATE`.
- **Holding a claim**: a claim lasts 10 minutes and every `working` renews it, so a long fix keeps calling `working`. Only the claim's holder (the same token) may report progress (`409 handoff_claimed_elsewhere`). A lapsed claim reads as `pending` again and another watcher may take it.
- **Expiry is computed when read** (`effectiveState` in `core/handoffs.ts`, D36): no job rewrites rows. A handoff unfinished 7 days after it was made reads as `expired`.
- **Done**: `--version N` links a version already published (the route publishes nothing); the holder replies on the thread "Fixed in v5" (plus the note) and resolves it unless `--keep-open`. **Failed** needs a note and leaves the thread open.
- Every stored state change is an event (`handoff.created`, `handoff.updated`, §15.1), so the browser shows progress live ("Agent is working on this…"). Lapses and expiry, being computed, write no event.

## 11.6 `awiki watch`

```text
$ awiki watch --json
{"handoff":{"id":"ho_…","page":"pg_…","thread":{…untrusted…},"state":"claimed"},"next":["awiki handoff working ho_…"]}
```

- Long-polls `POST /handoffs/watch` (≤ 25 s per request, re-polls until `--timeout` total, default 25 s so it fits agent tool-call limits); exit 8 when nothing arrived. It sends the agent session (`AWIKI_AGENT_SESSION` or the agent's own variable, §17.4), which is what the first-claim rule matches. POST, not GET, because it claims.
- `--once` returns after the first handoff; without it, prints one JSON line per handoff until timeout.
- Claims atomically: two watchers never get the same handoff.
- Agent skills (§17.2) teach the loop: watch → working → fix → publish → done.

## 11.7 Local review server

`awiki review report.html` is the same loop without a server round-trip, for iterating on a draft before publishing. It takes a local HTML or Markdown file; for a published page, save its source first (`awiki content <page> --out draft.html`).

1. Starts `http://127.0.0.1:<port>` in the background, serving the file inside the same reader shell in **local mode** (no account, notes stored in `.awiki-review/<file>.json` next to the file, with a `.gitignore` so they stay out of commits). Local mode has no sharing, reactions, handoffs or older versions.
2. Opens the browser; the person selects text, or comments on the whole page, and writes notes. (Notes on elements come with the reader's comment mode, §11.2.)
3. `awiki review wait` (in the agent's session) blocks until notes arrive (50 s per call by default), prints them as JSON. Each thread is given out once, and again when the person replies, edits or reopens it.
4. The agent edits the file; the server watches it and reloads the page; `awiki review resolve <id> --note …` marks notes handled.
5. `awiki review stop` ends it. Its open notes can go along as comments: `awiki publish <file> --with-review-notes` (D22).

Only one agent session "owns" a review server; a second `review wait` gets `conflict` (`owned`) unless `--takeover`.

**Security.** Notes become work for an agent, so nothing but the person's browser may write them. The server listens on 127.0.0.1 only and checks `Host` (DNS rebinding); every request needs the review's random key (a `SameSite=Strict` cookie set by the opened address, or a bearer token for the CLI, kept in a 0600 file in the state directory); browser writes also need our `Origin`. The draft runs in the usual sandbox from a second port, with the content origin's CSP, so it can't reach the API. A review with no open tab and no waiting agent stops after 8 hours.
