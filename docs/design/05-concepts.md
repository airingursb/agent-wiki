# 5. Concepts and naming

## 5.1 Glossary

| Term | Meaning |
| --- | --- |
| **Page** | The unit of publishing. Has a permanent id `pg_…`, an address `<space>/<slug>`, a kind, a visibility, an owner, and a list of versions. |
| **Kind** | `html`, `md`, `slides`, `app` (§1.4). Can change between versions (e.g. an `html` page becomes `slides`). |
| **Space** | A namespace of pages with members and roles. Every user has a **personal space** named by their handle; **team spaces** are created explicitly (§12.3). |
| **Slug** | The page's name within its space: `[a-z0-9]` with inner hyphens, 1–64 chars. |
| **Address** | `awiki://<space>/<slug>`. Renaming a page or moving it to another space leaves an **alias** so old addresses keep resolving. |
| **Version** | An immutable snapshot: body blob (sha256), kind, title, note, author, provenance. Numbered `1, 2, 3…` per page, and also addressable by id `v_…`. |
| **Live version** | The version readers see by default; normally the latest. |
| **Base version** | The version a writer last saw. Sent on every write; a mismatch with the live version is a conflict (§7.4). |
| **Provenance** | Who and what produced a version: actor, token, agent session, host, cwd, source path, git commit, client version (§7.6). |
| **Rendition** | The Markdown + data + checks derived from a version (§13.1). |
| **Asset** | An uploaded image, video or file, referenced from pages as `/assets/ast_…` (§14.1). |
| **Comment / thread** | A thread starts with a root comment carrying an **anchor**; replies hang off it. Threads are open or resolved (§11). |
| **Anchor** | Where a thread is pinned: a text quote, an element, an image region, or the page as a whole (§11.2). |
| **Handoff** | A request for an agent session to act on a thread (§11.5). |
| **Actor** | Who is making a request: a user, through a session or a token, possibly anonymous (§12.1). |
| **Grant** | Per-page `read` or `edit` access given to a user (later: group) (§12.5). |
| **Visibility** | `private`, `password`, `internal`, `public` (§12.2). |
| **Pass** | A short-lived signed capability that lets the content origin serve one version to one viewer (§8.3). |
| **Folder** | A named collection of pages inside a space; a page can be in many folders (§12.8). |
| **Mount** | A local directory mirroring the renditions of pages in a scope, for agents to read (§13.5). |

## 5.2 Identifiers

Prefixed, opaque, URL-safe; 12 characters of lower-case Crockford base32 after the prefix (`core/ids.ts`, merged in #16).

| Prefix | Names | Prefix | Names |
| --- | --- | --- | --- |
| `pg_` | page | `ast_` | asset |
| `v_` | version | `sp_` | space |
| `cm_` | comment | `fd_` | folder |
| `ho_` | handoff | `tk_` | API token |
| `usr_` | user *(proposed, D1)* | `ses_` | browser session *(proposed)* |
| `sl_` | share link *(proposed)* | `ar_` | access request *(proposed)* |
| `ev_` | event *(proposed)* | `wh_` | webhook *(proposed)* |
| `job_` | job *(proposed)* | `req_` | request id *(proposed)* |

Ids never encode meaning (not the slug, not the time). Sorting by creation uses `created_at`.

## 5.3 Selectors

Everything that names a page accepts the same forms (`core/selector.ts`, merged in #16):

| Form | Example | Notes |
| --- | --- | --- |
| Page id | `pg_7f3k2m9qx0ab` | |
| Id + version | `pg_7f3k2m9qx0ab@3`, `@v3`, `@v_0123456789ab` | |
| Address | `awiki://team/q4-report[@3]` | Resolved through aliases |
| URL | `https://wiki.example.com/p/pg_…[@3]` | Origin is kept: the CLI uses it to pick the server |
| Path | `/p/pg_…` | |
| Local file | `./report.html`, `docs/a.md` | Resolved through the CLI's binding store (§10.5) |

A bare word (`report`) is rejected with a hint, not guessed.

## 5.4 Version notation

- `@N` / `@vN`: version number N (≥ 1). Stable forever.
- `@v_…`: version id. Stable forever.
- No suffix: the live version. Responses always include the concrete `version.number` and `version.id` they served, so a client can pin follow-up reads.

There are no symbolic names like `@latest` or `@published` in v0.x (D12).
