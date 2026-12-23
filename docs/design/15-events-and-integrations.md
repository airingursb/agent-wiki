# 15. Events, notifications and integrations

## 15.1 Outbox

Every state change writes an event row **in the same transaction** as the change (`events` table, §6.4). Consumers read by `seq`, so nothing is lost if a consumer is down. On Postgres, `seq` values are allocated in insert order but become visible in commit order, so a tailer could move past an event that commits late. Every transaction that writes events therefore takes `pg_advisory_xact_lock(hashtext('awiki.events'))` just before its first event insert, which makes commit order equal `seq` order (`0002_events.pg.sql`). SQLite serialises writers and needs nothing.

| Event | Payload (abridged) |
| --- | --- |
| `page.created`, `page.published` | page, version, author, note, `unchanged: false` |
| `page.updated` | changed fields (slug, space, visibility, display) |
| `page.deleted`, `page.restored` | page |
| `comment.created`, `comment.edited`, `comment.deleted` | page, thread, comment, parent, mentions |
| `thread.resolved`, `thread.reopened` | page, thread (by = the event's actor) |
| `reaction.added`, `reaction.removed` | page, thread, comment, name |
| `handoff.created`, `handoff.updated` | page, thread, handoff, state, target |
| `access.requested`, `access.decided` (grant changes are `page.updated`, D37) | page, request, requester, scope; managers only, and the requester on approval (D38) |

Payloads contain ids and metadata, **never page or comment bodies and never titles** (D37): receivers fetch what they need with their own access. The schemas are `Event` and `*EventData` in `api/openapi.yaml`.

## 15.2 Server-Sent Events

| Stream | Who | Contains |
| --- | --- | --- |
| `GET /pages/:id/events` | `canRead` | Events for that page |
| `GET /events` | signed-in user | Events relevant to me: pages I own or subscribe to, threads I started or replied in, mentions, handoffs targeting me or that I asked for; not events I caused |

Streams resume with `Last-Event-ID` (= `seq`) or `?after=`, filter with `?types=`, and answer one JSON page instead with `Accept: application/json`. Each event is delivered only if the receiver can read its page at that moment (deleted pages: `canManage`). Permission is checked when the stream opens and every 60 s; losing access ends it with `stream.closed`. Subscriptions are `PUT/DELETE /pages/:id/subscription` (D37). With several instances, each instance tails the outbox; Postgres `LISTEN/NOTIFY` wakes tailers instead of polling.

## 15.3 Webhooks (v0.5)

Space admins and deployment admins register `POST` endpoints for event types in a space (or the whole deployment, admin only). Delivery: JSON body, `X-Awiki-Signature: sha256=<HMAC of body>`, `X-Awiki-Event`, `X-Awiki-Delivery`; retries with backoff for 24 h; a per-webhook cursor records progress. Payloads are filtered as if read by the webhook's creator.

## 15.4 Notifications

In-app first: a bell in the reader and `awiki notifications` (v0.3, D40) list mentions, replies in my threads, comments and new versions on pages I own or follow, resolved threads, handoffs for my agent and results of those I asked for, access requests, and "X shared a page with you". They are worked out from the outbox and the grants when someone looks (`GET /notifications`), so they follow what the person can read at that moment. One time per person says what they have seen. Reactions are not notified. Email/chat delivery is done by plugins listening to the same events (§15.5).

## 15.5 Plugins and integrations

agent-wiki core does not know about any chat tool, issue tracker or SSO vendor. Integrations are small services that:

- consume webhooks or the SSE stream (e.g. post "Alice published Q4 report" to a channel, DM a person when mentioned);
- call the API with a token (e.g. turn a long chat answer into a page and post only the link; unfurl `/p/` links with title and cover for members);
- provide group membership for grants (later, D23).

The repo will ship examples (`examples/integrations/slack`, `…/lark`, `…/github`) rather than built-in connectors.

## 15.6 Linking to external work

Pages can carry free-form `links` metadata (v0.3, D39): `[{ rel: "issue", url: "https://github.com/…/issues/12" }, { rel: "task", url: "…" }]`, set with `awiki publish --link issue=<url>` or `awiki link <page>`. They are shown in the reader, and `awiki list --link <url>` (`GET /pages?link=`) finds "pages delivered for this issue" without agent-wiki knowing about trackers.
