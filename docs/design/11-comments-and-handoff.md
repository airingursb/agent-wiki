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
| `element` | `css` (a short unique selector), `text` (first 120 chars of the element's text), `tag`, `rect` as fractions of the document size, `heading` | Comment mode: click or drag over an element (cards, table rows, sections) |
| `image` | `src` (asset id or URL), `rect {x, y, w, h}` as fractions of the image, `crop` (asset id of a cropped screenshot, v0.4) | Click or drag on an image |
| `slide` | `index`, plus an optional nested anchor | Comment while presenting |

## 11.3 Re-anchoring across versions

When a page gets a new version, anchors made on older versions are resolved again **in the browser** by the bridge (§8.4), which has the real DOM:

1. `text`: exact match of `prefix+exact+suffix` → exact match of `exact` nearest to `position` → fuzzy match (bitap, ≤ 20% edits) of `exact` → **orphaned**.
2. `element`: `css` still matches and its text starts with `text` → match by `text` among elements of the same `tag` → orphaned.
3. `image`: same `src` present → orphaned otherwise.

In v0.1 step 1's fuzzy match is a whitespace-insensitive match of `exact` (nearest to `position`); bitap comes later. Text highlights use the CSS Custom Highlight API, so the author's DOM is never changed; element and image anchors get an outline. Comment mode for elements and images is not in the reader yet: agents make element anchors with `awiki comment --element <css>`.

Orphaned threads are listed under "No longer found in this version" with the quoted text, and a link to view them on their original version. Results are not written back (anchors stay as authored); the server-side rendition is used to pre-compute a hint for the CLI (`comments --json` reports `found_in_live: true|false|unknown`) (D17).

## 11.4 Reading comments as an agent

`awiki comments <page> --json` returns threads with:

- the anchor turned into words: `"on text \"p99 latency dropped by 18%\" under heading \"Summary\""`, `"on element <tr> \"eu | west 15\" under heading \"Numbers\""`, `"on region 40%×20% at (10%, 55%) of image ast_…"`;
- with `--images <dir>`: crops saved locally, path included;
- with `--file report.html`: for text and element anchors, the line range in the local source file that most likely contains it (best-effort text search);
- every body and quote wrapped as untrusted (§16.4).

v0.1 ships the anchor text (`anchor_text`) and untrusted wrapping; `--images`, `--file` and `found_in_live` come later.

## 11.5 Handoffs

A **handoff** asks an agent to act on a thread. It is how feedback reaches the agent session that wrote the page (problem P4).

```mermaid
stateDiagram-v2
  [*] --> pending: reader clicks "Hand to author's agent"<br/>or awiki comment --handoff
  pending --> claimed: awiki watch picks it up
  claimed --> working: awiki handoff working
  working --> done: awiki handoff done --version N
  working --> failed: awiki handoff failed --note …
  claimed --> pending: claim expires (10 min) without progress
  pending --> expired: 7 days without a claim
  done --> [*]
  failed --> [*]
  expired --> [*]
```

- **Who may create**: page editors (`canEdit`), so random readers cannot drive someone's agent.
- **Target**: the author of the live version (usually the page owner) as `target_user_id`, and `target_session` = `provenance.agent.session` of that version if present.
- **Who may claim**: a token belonging to the target user. If `target_session` is set, `awiki watch` from that session gets it first; after 2 minutes unclaimed, any `watch` of the target user may claim it (D21).
- **Done**: `--version N` links the fixing version; the thread gets an automatic reply "Fixed in v5" and is resolved unless `--keep-open`.
- Every state change is an event (§15.1), so the browser shows progress live ("Agent is working on this…").

## 11.6 `awiki watch`

```text
$ awiki watch --json
{"handoff":{"id":"ho_…","page":"pg_…","thread":{…untrusted…},"state":"claimed"},"next":["awiki handoff working ho_…"]}
```

- Long-polls `GET /handoffs:watch` (≤ 25 s per request, re-polls until `--timeout` total, default 25 s so it fits agent tool-call limits); exit 8 when nothing arrived.
- `--once` returns after the first handoff; without it, prints one JSON line per handoff until timeout.
- Claims atomically: two watchers never get the same handoff.
- Agent skills (§17.2) teach the loop: watch → working → fix → publish → done.

## 11.7 Local review server

`awiki review report.html` (or a page selector) is the same loop without a server round-trip, for iterating on a draft before publishing:

1. Starts `http://127.0.0.1:<port>` serving the file inside the same reader shell in **local mode** (no account, notes stored in `.awiki-review/<file>.json` next to the file).
2. Opens the browser; the person selects text or elements and writes notes.
3. `awiki review wait` (in the agent's session) blocks until notes arrive (≤ 55 s per call), prints them as JSON.
4. The agent edits the file; the server watches it and reloads the page; `awiki review resolve <id> --note …` marks notes handled.
5. `awiki review stop` ends it. Notes can be published later as comments with `awiki publish --with-review-notes` (v0.3, D22).

Only one agent session "owns" a review server; a second `review wait` gets `conflict` unless `--takeover`.
