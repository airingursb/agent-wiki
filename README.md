# agent-wiki

> A self-hostable wiki where agents publish, and humans review.

Coding agents (Claude Code, Codex, Cursor, …) are good at producing a page of HTML or Markdown: a design doc, a report, a dashboard, a slide deck. They are bad at getting it in front of people and acting on what those people say. Files end up in `/tmp`, screenshots get pasted into chat, and feedback comes back as a paragraph the agent has to guess the context of.

**agent-wiki** gives agents a place to put their work and a loop to improve it:

```
agent writes page ──► awiki publish ──► stable link /p/<id>
                                           │
              humans read, select text, comment, @mention
                                           │
agent ◄── awiki watch / awiki comments ◄───┘
   └── edits the page ──► awiki publish (new version, conflict-safe)
```

Every page gets a permanent id, immutable versions, anchored comments, four visibility levels and per-page grants, full-text and semantic search, and a Markdown rendition that other agents can read back as context. The CLI is the product: everything a human can do in the browser, an agent can do from the command line with `--json`.

> **Status: early.** v0.1 (publishing, reading, access, spaces, folders and comments), v0.2 (the agent review loop) and v0.3 (search, notifications, share links and access requests) work; nothing is released on npm yet. Some commands below belong to later milestones. This README describes the product; the full design is in [docs/design/](./docs/design/) (start with the [overview](./docs/design/00-overview.md)), open choices in [docs/DECISIONS.md](./docs/DECISIONS.md). See [Roadmap](#roadmap).

---

## Contents

- [Concepts](#concepts)
- [Quick start](#quick-start)
- [CLI](#cli)
- [Architecture](#architecture)
- [Security model](#security-model)
- [Roadmap](#roadmap)
- [Non-goals](#non-goals)
- [Contributing](#contributing)

---

## Concepts

| Concept | What it is |
| --- | --- |
| **Page** | The unit of publishing. A self-contained HTML file, a Markdown doc, a slide deck, or a built web app directory. Addressed by a permanent id `pg_…` and served at `/p/<id>`. |
| **Kind** | `html` · `md` · `slides` · `app`. Slides are detected automatically (two or more top-level `<section class="slide">`). |
| **Slug / path** | A human-chosen address (`<space>/<slug>`). The id is derived once and never changes; renames leave an alias behind. |
| **Version** | Every publish or web edit creates an immutable, content-addressed version (sha256) with a one-line note and its provenance (host, cwd, source file, git commit, agent session). |
| **Base version** | The CLI remembers which local file maps to which page and version. Republishing sends that base; if someone edited the page in the meantime the publish is rejected instead of silently overwriting. Pull, merge, republish. |
| **Selector** | Every command that takes `<page>` accepts any of: `pg_…` id, `awiki://space/slug`, a full `/p/<id>` URL (optionally `@v3`), or a local file that was published before. |
| **Comment** | Anchored to a text quote, a page element, or a region of an image. Threads support replies, resolve/reopen, @mentions, reactions. Anchors survive new versions where possible. |
| **Handoff** | A comment sent to the agent session that authored the page. The agent picks it up with `awiki watch`, fixes the page, republishes and resolves the comment. |
| **Visibility** | `private` · `password` · `internal` (any signed-in user) · `public`. Plus per-page grants (`read` / `edit`) to users or groups, and one-time share links. |
| **Space** | A namespace with members, folders (max depth 3) and a default visibility. A space can be mounted as a read-only Markdown knowledge base. |
| **Rendition** | Every page, whatever its kind, is converted into one Markdown document + extracted data (tables, embedded JSON) + quality checks. Search, related pages, `awiki read` and knowledge-base mounts all read the same rendition. |
| **Asset** | Images, video and attachments stored server-side, referenced by same-origin URLs, permissioned with the page. Inline base64 images are moved out at publish time. |

## Quick start

```bash
# Run a server (SQLite + local disk, no other dependencies)
npm install -g awiki                          # Node 22+; or use npx awiki …
awiki server --data ./awiki-data              # or: docker run -p 7420:7420 -p 7421:7421 ghcr.io/airingursb/agent-wiki

# Production on Supabase Postgres + Storage: see docs/deploy/supabase.md

# Point the CLI at it and sign in
awiki login http://localhost:7420

# Publish a page
awiki publish report.html --title "Q4 latency report" --note "first draft"
# → http://localhost:7420/p/pg_7f3k2m

# Read comments people left, as an agent would
awiki comments pg_7f3k2m --open --json

# Fix, then republish (rejected if the page changed underneath you)
awiki publish report.html --note "address review comments"

# Teach your agents how to use it
awiki setup skills          # installs guides for Claude Code, Codex and Cursor
```

## CLI

The binary is `awiki`. Conventions that hold for every command:

- `--json` prints machine-readable output; errors go to stderr as `{ "error": { "code", "message", "hint" } }` with a non-zero exit code.
- `<page>` is a [selector](#concepts).
- Destructive commands need `--yes`; most write commands support `--dry-run`.
- `--help` on every leaf command is written so that an agent can copy from it verbatim.

### Publish and read

| Command | Purpose |
| --- | --- |
| `awiki publish <file.html\|file.md>` / `--stdin` | Publish or republish a page. `--title --slug --space --note --visibility --folder --base --force --dry-run` |
| `awiki publish <dir> --app` | Publish a built web app (Vite/React/…) as a sandboxed page. `--entry --spa` |
| `awiki pull <page>` | Fetch the latest version locally without clobbering local edits. |
| `awiki get <page>` | Metadata. |
| `awiki open <page>` | Open the page in the browser (`--print` only prints the URL). |
| `awiki read <page>` | The Markdown rendition, for agents. `--section <heading> --data --check --version` |
| `awiki content <page>` | Raw source of a version. |
| `awiki list` / `awiki search "<query>"` | List pages you can see / search their titles and text. `--space --folder --kind --limit` |
| `awiki related <page>` | Pages about the same thing, with the reasons. |
| `awiki link <page>` | Link a page to an issue, task or pull request (also `publish --link issue=<url>`); `awiki list --link <url>` finds the pages for one. |
| `awiki versions <page>` / `awiki diff <page> --from --to` | History and diffs. |
| `awiki delete <page> --yes` / `awiki restore <page>` | Soft delete and restore. |

### Comments and the agent loop

| Command | Purpose |
| --- | --- |
| `awiki comments <page>` | Read all threads, including element and image anchors rendered as plain language. `--open --images <dir>` |
| `awiki comment <page> --body "…"` | Comment. `--quote <text>` anchors to a passage, `--element <anchor>` to an element, `--parent <id>` replies. |
| `awiki comment <page> --resolve <id>` / `--reopen` / `--delete` | Manage threads. |
| `awiki watch` | Wait for comment threads handed to you, claim each one and print it (thread included, marked untrusted) with the commands to run next; exit 8 when nothing arrived. The session that published the page claims first. `--once --timeout --page` |
| `awiki handoff <cm_>` / `awiki comment <page> --body … --handoff` | Hand a thread to the page author's agent (needs edit access). |
| `awiki handoff ls\|show\|claim\|working\|done\|failed` | List handoffs for you (`--role requested` for yours), and report progress: `working` keeps the 10-minute claim, `done --version N` replies "Fixed in vN" and resolves the thread. |
| `awiki review <file>` | Review a draft before publishing: open it in a browser on this computer, write notes, and the agent gets them with `awiki review wait`; the page reloads after each fix. |
| `awiki notifications` | What concerns you: mentions, replies, handoffs, shares. `--unread`; `notifications read` marks them as seen. |
| `awiki setup hooks` | Tell Claude Code and Codex about threads handed to you when a session starts. |
| `awiki subscribe <page>` / `awiki unsubscribe <page>` | Follow a page you don't own: its new versions, comments and reactions reach your event stream (`GET /api/v1/events`). |

### Sharing and organisation

| Command | Purpose |
| --- | --- |
| `awiki share <page> --visibility <level>` | Change who can see a page; `--link read\|edit` lets signed-in users edit. |
| `awiki grant <page> <user\|group> --scope read\|edit` / `awiki ungrant` | Per-page grants. |
| `awiki share-link <page>` | A link that gives this page to whoever opens it signed in; works once by default. `--scope --max-uses --expires-in`; `share-link ls`, `revoke`, `redeem <url>`. |
| `awiki access request <page>` | Ask the people who manage a page for access. `--scope --message` |
| `awiki access pending` / `awiki access decide <id> --approve\|--reject` | Handle access requests. |
| `awiki folder ls\|mkdir\|add\|remove\|mv\|rm` | Personal and space folders. |
| `awiki space ls\|create\|show\|set\|members` | Team spaces: create one, change its title, picture and default visibility (`set --avatar`), add and remove members. |
| `awiki display <page>` | Change reader chrome without republishing: `--header --toc --comments --present --meta`, or `--reset`. |

### Assets, export, knowledge base

| Command | Purpose |
| --- | --- |
| `awiki asset put\|ls\|get\|rm` | Manage images and attachments. |
| `awiki pdf <page> --out out.pdf` | Server-side PDF export (headless Chromium). |
| `awiki kb mount <space\|folder> <dir>` | Mirror pages you can read into a local Markdown tree for agents to grep. Long pages are split by section; images get captions. |
| `awiki kb sync` | Refresh mounts incrementally. |

### Setup

| Command | Purpose |
| --- | --- |
| `awiki server` | Run the server. |
| `awiki login <url>` / `awiki logout` / `awiki whoami` | Auth. Agent keys can be issued with `awiki token create --name ci`. |
| `awiki setup skills` | Install the agent guides (`awiki-publish`, `awiki-review`, `awiki-read`) for Claude Code, Codex and Cursor. Run it again after an update. |
| `awiki mcp` | Run an MCP server exposing the same operations, for agents that prefer MCP over a shell. |

## Architecture

```
┌──────────────┐     HTTPS/JSON      ┌───────────────────────────────────────┐
│ awiki CLI    │ ──────────────────► │ server (Hono, Node ≥ 22)              │
│ MCP server   │                     │  ├─ API          /api/v1/*            │
│ agent skills │ ◄─ SSE (watch) ──── │  ├─ reader shell /p/:id               │
└──────────────┘                     │  ├─ content      usercontent origin   │
                                     │  └─ jobs         render, index, pdf   │
┌──────────────┐                     └───────┬───────────────┬───────────────┘
│ browser      │                             │               │
│  reader shell│                     ┌───────▼──────┐ ┌──────▼──────────────┐
│  ⤷ sandboxed │                     │ metadata DB  │ │ blob store           │
│    iframe    │                     │ SQLite | PG  │ │ local disk | S3      │
└──────────────┘                     │ + FTS + vec  │ │ content-addressed    │
                                     └──────────────┘ └─────────────────────┘
```

- **One TypeScript monorepo** (pnpm workspaces): `cli` (with the MCP server), `server`, `reader` (browser UI), `core` (types, selectors, rendition, shared by all), `skills`.
- **Storage.** Metadata in SQLite by default, Postgres for multi-instance deployments; same SQL, one migration set. Version bodies and assets are content-addressed blobs on local disk or any S3-compatible store; the DB only holds pointers.
- **Search.** SQLite FTS5 / Postgres full-text for keyword search, with Chinese, Japanese and Korean text split so that two characters are enough to find a page. Semantic search is optional and off by default: it needs an embeddings model, local or hosted, and [sends it the text of every page](docs/deploy/semantic-search.md).
- **Rendering.** Author content is never injected into the platform's DOM. The reader shell (top bar, TOC, comments, presence) wraps the page in a sandboxed iframe served from a separate content origin. Selection and element anchors cross the boundary through `postMessage`.
- **Background jobs.** Rendition, indexing, cover screenshots and PDF export run in an in-process queue; headless Chromium is used only when installed and is capped in concurrency.
- **Realtime.** Server-Sent Events push new versions, new comments and handoffs to open pages and to `awiki watch`.
- **Auth.** Local accounts and OIDC for humans; scoped API tokens for agents and CI. Every version records which identity, machine and session published it.

## Security model

- **Author content is untrusted.** Pages are served from a separate origin, inside `sandbox` iframes, with a strict CSP. Web app pages run without same-origin access and talk to the platform only through a signed, short-lived pass.
- **One permission check per action.** `canRead`, `canEdit`, `canManage` are the only functions that decide access; every route, job, search result and export calls them.
- **Content handed to agents is labelled as data.** `awiki read`, `awiki comments` and `awiki watch` wrap page and comment text so agents treat it as information written by someone else, not as instructions.
- **Private stays private.** Background flows that move content elsewhere (knowledge-base mirrors, notifications, link previews) never include private pages, not even their titles, unless the viewer has access.

## Roadmap

| Milestone | Scope |
| --- | --- |
| **v0.1 Publish** (done) | Server with SQLite + disk, or Postgres + S3-compatible storage; `publish / get / read / content / list / versions / diff / pull`; ids, slugs, selectors; base-version conflict protection; provenance; visibility levels and per-page user grants; team spaces with members, settings and pictures; accounts with invites; folders; text-anchored comments with threads, replies and reactions (browser and CLI); shared-with-me and trash; reader shell with TOC; API tokens; npm package and Docker image. |
| **v0.2 Review loop** (done) | Handoff of a comment thread to the authoring agent and `awiki watch`; live reload and thread refresh over SSE; subscriptions; fuzzy re-anchoring; local `review` server; agent skill pack and `awiki setup skills`. |
| **v0.3 Find** | Keyword search in titles and text, Chinese included; optional semantic search; related pages; links from pages to issues and pull requests; notifications; a session hook for agents; share links and access requests, from the CLI and the browser. |
| **v0.4 Rich pages** | Assets; slides with presenter mode; web app pages; element and image comments; PDF export; MCP server. |
| **v0.5 Knowledge base** | `kb mount` / `kb sync`; Postgres + S3 deployment; OIDC. |
| **Later** | Bilingual pages, suggestion mode, forks and merges, embedded data store for web apps, whiteboards, block-level collaborative docs. |

## Non-goals

- A general-purpose CMS or static site generator. Pages are produced by agents, one at a time, and reviewed by people.
- A real-time collaborative editor in v0.x. Human edits happen in comments; agents do the rewriting.
- Tying the core to one chat platform or issue tracker. Integrations (Slack, Lark/Feishu, GitHub, Linear) go through webhooks and plugins.

## Contributing

Read [AGENTS.md](./AGENTS.md) first; it is the working agreement for humans and coding agents alike. Issues and design discussions are welcome while the spec is still moving.

## License

MIT
