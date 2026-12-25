# 12. Identity and permissions

## 12.1 Actors

Every request is made by an **actor**:

```ts
type Actor =
  | { kind: "anonymous"; unlocked: string[] }                       // page ids unlocked by password
  | { kind: "user"; user: UserRef; role: "admin" | "member" | "visitor";
      via: "session" | "token"; token?: { id: string; scopes: Scope[]; space?: string };
      unlocked: string[] };
```

- `admin`: operates the deployment; can manage every page (for moderation), but this is audited (§16.6).
- `member`: normal account; can create pages in their personal space and in spaces where they are editor+.
- `visitor`: external account (e.g. a contractor); sees only pages shared with them explicitly or `public` ones; `internal` does not include visitors (D8).

## 12.2 Visibility

| Level | Who can read, beyond the people in §12.3–12.5 |
| --- | --- |
| `private` | nobody else |
| `password` | anyone who enters the page password (unlock lasts 24 h per browser/CLI) |
| `internal` | any signed-in `member` or `admin` |
| `public` | anyone, including anonymous |

`link_edit` (only meaningful for `internal` and `public`): signed-in members who can read may also **edit** (publish new versions, change display). Anonymous users never edit.

## 12.3 Spaces and roles

| Space role | Read | Comment | Edit pages | Manage pages | Manage space |
| --- | --- | --- | --- | --- | --- |
| viewer | all pages in the space | yes | — | — | — |
| editor | yes | yes | yes; create pages | own pages | — |
| admin | yes | yes | yes | all pages | members, settings |

A personal space has exactly one admin, its owner, and no other members. The owner's role comes from `spaces.owner_id`, not from a `space_members` row; personal spaces have no member rows. A page's **owner** can always manage it. Space roles apply to every page in the space regardless of visibility; visibility only widens access beyond members.

**Settings (D35).** Space admins and deployment admins change a team space's title, picture and default visibility, and its members, at `/spaces/<name>/settings` or with `awiki space set` and `awiki space members`. Other members see the same page read-only; people outside the space get 404. A space always keeps at least one admin. A personal space's title and picture are its owner's name and profile picture; only its default visibility changes there. Anyone signed in, except visitors, can create a team space from the home sidebar or with `awiki space create`, and becomes its admin.

## 12.4 The three predicates

All access decisions go through `core/permissions.ts` (AGENTS.md hard rule 6). The inputs are plain data so the functions are pure:

```ts
interface PageAccess {
  ownerId: string; spaceRole: SpaceRole | null;        // actor's role in the page's space
  visibility: Visibility; linkEdit: boolean;
  grant: "read" | "edit" | null;                       // actor's grant on this page
  deleted: boolean;
}
canRead(actor, page): boolean
canComment(actor, page, comments): boolean   // = canRead && signed-in user && comments === "on" && token has `comment` (D32)
canEdit(actor, page): boolean
canManage(actor, page): boolean
canCreateIn(actor, spaceRole): boolean
```

Decision table (first matching row wins; a deleted page is readable only by those who can manage it):

| Actor | canManage | canEdit | canRead |
| --- | --- | --- | --- |
| page owner | ✓ | ✓ | ✓ |
| deployment `admin` | ✓ | ✓ | ✓ |
| space `admin` | ✓ | ✓ | ✓ |
| space `editor` | — | ✓ | ✓ |
| grant `edit` | — | ✓ | ✓ |
| space `viewer` / grant `read` | — | link_edit && member | ✓ |
| member, `internal` / `public` | — | link_edit | ✓ |
| visitor, `public` | — | — | ✓ |
| anyone, `password`, unlocked | — | — | ✓ |
| anonymous, `public` | — | — | ✓ |
| otherwise | — | — | — |

**Token scopes narrow, never widen** (§12.6):

- Every action needs `read`. `canEdit` also needs `write`. `canManage(actor, page, "settings")` (rename, move, delete, restore) also needs `write`; `canManage(actor, page, "share")` (visibility, password, `link_edit`, grants) also needs `share`. A token that can't read a page can't change it either.
- A token whose space restriction is malformed (anything but null or a non-empty id) sees nothing.
- A deployment `admin` acting through a token gets moderator rights only if the token has the `admin` scope; otherwise they are treated like any other user.
- A token restricted to a space sees nothing outside it, not even `public` pages.
- Browser sessions carry every scope.

`canCreateIn(actor, space)`: one's own personal space (visitors included), or a team space where one is `editor` or `admin`; deployment admins get no create rights in other people's spaces. `canComment` arrives with comments in v0.2.

**Deleted pages**: nobody reads or edits them. `manageDenial`/`canManage` refuse them with `gone` unless called with `{ allowDeleted: true }` (restore). A list with `includeDeleted` adds the actor's trash (`canSeeInTrash`).

**Denials.** `readDenial`, `editDenial` and `manageDenial` return why an action is refused, shaped like the §12.9 response (`not_found`, `gone`, or `forbidden` with `need` and an optional `reason`), or null; `canRead`/`canEdit`/`canManage` are "no denial". Routes map a denial straight to an error; they never re-derive the order of checks.

**Loading.** `selectPageAccess(db, actor)` in `permissions-sql.ts` is the one query that builds `PageAccess` (the actor's space role and grant); the property test runs through it.

The contract is `packages/core/src/permissions.ts` and `permissions-sql.ts` (#6); where they are more precise than this section, they win.

**One function, two forms.** Lists and search must filter before pagination (hard rule 6), which needs a SQL condition. `core/permissions.ts` therefore also exports `readableWhere(eb, actor, { includeDeleted })`, a Kysely expression equivalent to `canRead` (live pages only unless `includeDeleted`). A property test generates random actors and pages, inserts them into SQLite and Postgres, and asserts that `SELECT … WHERE readableWhere(actor)` returns exactly the pages for which `canRead` is true (D5).

## 12.5 Grants

- Per page, per user: `read` or `edit`. Granting needs `canManage`.
- `awiki grant <page> <handle|email> --scope edit`; unknown emails get an invite (v0.3) or an error in v0.1.
- Groups (and chat-group grants, as some deployments want) come later through a `groups` table and plugin-provided membership (§15.5, D23).

## 12.6 Tokens

- Plaintext: `awiki_` + 43 base64url chars (32 random bytes). Stored as sha256 only; shown once.
- Scopes: `read`, `write` (publish, page settings), `comment`, `share` (visibility, grants), `tokens`, `admin`. Default for `awiki login`: `read write comment share`.
- Optional `space` restriction: the token acts only within one space.
- Every request records `last_used_at` (coalesced to once a minute).
- CLI login flow (`awiki login <url>`): `POST /auth/cli/start` → the CLI opens `verify_url` showing a short code → the user approves in the browser (choosing scopes and expiry) → the CLI's poll returns the token. No password ever passes through the CLI.
  - `verify_url` is `/login/cli?code=XXXX-XXXX` on the app origin: a server-rendered form (no script) that sends signed-out visitors through `/login` first. The user may narrow the requested scopes, limit the token to one of their spaces and pick an expiry (30 / 90 / 365 days or never). The CLI's `client` string is shown HTML-escaped and labelled unverified, since anyone can start a login with any text.
  - The request lives 10 minutes; polls faster than every 2 s get `429`. The token is minted by the poll that claims the approved row, so its plaintext is never stored and only one poll receives it; later polls see `expired`.
  - Approving is the one browser-only write (AGENTS.md hard rule 1): it is how a CLI gets its first token. Agents without a browser use `awiki login --token`.
- Agent sandboxes without a browser: `awiki login --token <t>` or `AWIKI_TOKEN`.

## 12.7 Sign-in

| Method | Milestone |
| --- | --- |
| Local accounts (handle + password, scrypt), first user becomes admin via `awiki server --bootstrap-admin` | v0.1 |
| OIDC (any provider), with email-domain → role mapping | v0.5 |
| Plugin-provided (e.g. company SSO with custom claims) | later |

Sessions: random 32-byte secret in an `HttpOnly; Secure; SameSite=Lax` cookie; sha256 stored; 30-day sliding expiry. State-changing browser requests need the session cookie **and** a same-origin `Origin` header (CSRF, §16.3).

Accounts (D30, v0.1):

- New people join through an admin's single-use invite link (`/invite#<code>`, 1–30 days, a role). They pick their handle, name and password; the handle never changes.
- Account passwords are at least 12 characters. Changing one needs the current password and ends every other browser session.
- People can list their signed-in browsers (`last_seen_at`) and end one or all but the current one. Tokens are managed separately (§12.6).

## 12.8 Folders

In v0.1 since D31; API and CLI there.

Folders organise pages without changing who can see them. A folder belongs to a space; a page can be in folders of any space the adder can write to, as long as the adder can read the page. Personal folders (in one's personal space) work like private labels. Listing a folder shows only pages the viewer can read. Max depth 3, names ≤ 24 chars.

## 12.9 What not-allowed looks like

Each row is a `Denial` from `core/permissions.ts`.

| Situation | Response |
| --- | --- |
| Page exists, actor can't read, page not `password` | `404 not_found` (don't confirm existence). Signed-in people get a form to ask for access on the reader's not-found page (v0.3), the same whether or not the page exists, so it reveals nothing but the id they already have |
| `password` page, not unlocked | `403 forbidden` with `details.reason = "password_required"` |
| Can read, can't edit | `403 forbidden` with `details.need = "edit"` |
| Deleted, actor can manage | `410 gone` with `next: ["awiki restore …"]` |
| Deleted, actor can't manage | `404 not_found` |

## 12.10 Access requests (v0.3)

A member who hits a page they can't read can request `read` or `edit` with a message. Managers get a notification (§15.4) and decide in the browser or with `awiki access decide <ar_> --approve`. Approval creates a grant. At most one pending request per (page, requester). The request is answered the same way whether or not the page exists or is readable, and the requester is never told of a rejection; see D38 for this and for share links (one-time redeemable grants, §12.5).

In the browser: the not-found page posts to `/p/:id/request-access` (a plain form, no script) and returns to the same address, which opens the page once someone approves. Managers decide in the share menu (§8.2). A share link opens `/share`, which reads the secret from the fragment, asks signed-out visitors to sign in (keeping the secret in the tab's session storage, since `/login` can't carry a fragment) and redeems on a click, so a one-time link isn't spent on the wrong account.
