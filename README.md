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

> **Status: early.** v0.1 (publishing, reading, access, spaces, folders and comments), v0.2 (the agent review loop), v0.3 (search, notifications, share links and access requests) and v0.4 (images and files, slides, web apps, comments on any part of a page, PDFs and an MCP server) work; nothing is released on npm yet. What is marked v0.5 below is not there yet. This README describes the product; the full design is in [docs/design/](./docs/design/) (start with the [overview](./docs/design/00-overview.md)), open choices in [docs/DECISIONS.md](./docs/DECISIONS.md). See [Roadmap](#roadmap).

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
| **Version** | Every publish creates an immutable, content-addressed version (sha256) with a one-line note and its provenance (host, cwd, source file, git commit, agent session). |
| **Base version** | The CLI remembers which local file maps to which page and version. Republishing sends that base; if someone edited the page in the meantime the publish is rejected instead of silently overwriting. Pull, merge, republish. |
| **Selector** | Every command that takes `<page>` accepts any of: `pg_…` id, `awiki://space/slug`, a full `/p/<id>` URL (optionally `@v3`), or a local file that was published before. |
| **Comment** | Anchored to a text quote, a page element, an image or an area of it, a slide, or the whole page. Threads support replies, resolve/reopen, @mentions, reactions. Anchors survive new versions where possible. |
| **Handoff** | A comment sent to the agent session that authored the page. The agent picks it up with `awiki watch`, fixes the page, republishes and resolves the comment. |
| **Visibility** | `private` · `password` · `internal` (any signed-in user) · `public`. Plus per-page grants (`read` / `edit`) to users, and share links that work once by default. |
| **Space** | A namespace with members, folders (max depth 3) and a default visibility. From v0.5, a space can be mounted as a read-only Markdown knowledge base. |
| **Rendition** | Every page, whatever its kind, is converted into one Markdown document + extracted data (tables, embedded JSON) + quality checks. Search, related pages and `awiki read` all read the same rendition. For web apps it holds the text the app shows, when the server has Chromium. |
| **Asset** | Images, video and attachments stored server-side, referenced by same-origin URLs, permissioned with the page. Images over 64 KiB written into the HTML are moved out at publish time. |

## Quick start

```bash
# Install the CLI from a checkout (Node 22+ and pnpm), until it is on npm
git clone https://github.com/great-asy/agent-wiki && cd agent-wiki
pnpm install && pnpm build
npm install -g "$(node scripts/pack-cli.mjs)"

# Run a server (SQLite + local disk, no other dependencies).
# The first start prints a one-time password for alice.
awiki server --data ./awiki-data --bootstrap-admin alice

# Or in Docker. --build-arg CHROMIUM=1 adds what PDFs, covers and pictures of comments need (+400 MB);
# see docs/design/18-operations.md for its sandbox
docker build -t agent-wiki .
docker run -p 7420:7420 -p 7421:7421 -v awiki:/data -e AWIKI_BOOTSTRAP_ADMIN=alice agent-wiki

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

CI publishes the image of the main branch as `ghcr.io/great-asy/agent-wiki:main` (without Chromium). Pulling it needs `docker login ghcr.io` with access to the package as long as the package is not public.

## CLI

The binary is `awiki`. Conventions that hold for every command:

- `--json` prints machine-readable output; errors go to stderr as `{ "error": { "code", "message", "hint" } }` with a non-zero exit code.
- `<page>` is a [selector](#concepts).
- `awiki delete` needs `--yes`; `awiki publish` and `awiki setup` have `--dry-run`.
- `--help` on every leaf command is written so that an agent can copy from it verbatim.

### Publish and read

| Command | Purpose |
| --- | --- |
| `awiki publish <file.html\|file.md>` / `--stdin` | Publish or republish a page. `--title --slug --space --note --visibility --folder --base --force --dry-run` |
| `awiki publish <dir> --app` | Publish a built web app (Vite/React/…) as a sandboxed page. Publishing again uploads only the files that changed. `--entry --spa` |
| `awiki pull <page>` | Fetch the latest version locally without clobbering local edits. |
| `awiki get <page>` | Metadata. |
| `awiki open <page>` | Open the page in the browser (`--print` only prints the URL). |
| `awiki read <page>` | The Markdown rendition, for agents. `--section <heading> --data --check --version` |
| `awiki content <page>` | Raw source of a version. |
| `awiki list` / `awiki search "<query>"` | List pages you can see / search their titles and text. `--space --kind --mine --limit`; `list` also `--shared --trash`, `search` also `--folder`. |
| `awiki related <page>` | Pages about the same thing, with the reasons. |
| `awiki link <page>` | Link a page to an issue, task or pull request (also `publish --link issue=<url>`); `awiki list --link <url>` finds the pages for one. |
| `awiki versions <page>` / `awiki diff <page> --from --to` | History and diffs. |
| `awiki delete <page> --yes` / `awiki restore <page>` | Soft delete and restore. |

### Comments and the agent loop

| Command | Purpose |
| --- | --- |
| `awiki comments <page>` | Read all threads, with what each one is about in words. `--open`; `--images <dir>` saves a picture of the element, area or slide. |
| `awiki comment <page> --body "…"` | Comment. `--quote <text>` anchors to a passage, `--element <css>` to an element, `--parent <id>` replies. |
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
| `awiki grant <page> <user> --scope read\|edit` / `awiki ungrant` | Per-page grants. |
| `awiki share-link <page>` | A link that gives this page to whoever opens it signed in; works once by default. `--scope --max-uses --expires-in`; `share-link ls`, `revoke`, `redeem <url>`. |
| `awiki access request <page>` | Ask the people who manage a page for access. `--scope --message` |
| `awiki access pending` / `awiki access decide <id> --approve\|--reject` | Handle access requests. |
| `awiki folder ls\|mkdir\|add\|remove\|mv\|rm` | Personal and space folders. |
| `awiki space ls\|create\|show\|set\|members` | Team spaces: create one, change its title, picture and default visibility (`set --avatar`), add and remove members. |
| `awiki display <page>` | Change reader chrome without republishing: `--header --toc --comments --present --meta`, or `--reset`. |

### Files, PDFs, knowledge base

| Command | Purpose |
| --- | --- |
| `awiki asset put\|ls\|get\|rm` | Manage images and other files that pages use, at `/assets/ast_…`. `publish` uploads large inline images by itself. |
| `awiki pdf <page> --out out.pdf` | Save a page as a PDF with selectable text, one slide per page for decks. Needs Chromium on the server. `--paper --landscape --version` |
| `awiki kb mount <space\|folder> <dir>` (v0.5) | Mirror pages you can read into a local Markdown tree for agents to grep. Long pages are split by section; images get captions. |
| `awiki kb sync` (v0.5) | Refresh mounts incrementally. |

### Setup

| Command | Purpose |
| --- | --- |
| `awiki server` | Run the server. |
| `awiki login <url>` / `awiki logout` / `awiki whoami` | Auth. Agent keys can be issued with `awiki token create --name ci`. |
| `awiki setup skills` | Install the agent guides (`awiki-publish`, `awiki-review`, `awiki-read`) for Claude Code, Codex and Cursor. Run it again after an update. |
| `awiki mcp` | Run an MCP server with the same operations as 13 tools, for agents that use tools rather than a shell. |

## Architecture

```
┌──────────────┐     HTTPS/JSON      ┌───────────────────────────────────────┐
│ awiki CLI    │ ──────────────────► │ server (Hono, Node ≥ 22)              │
│ MCP server   │                     │  ├─ API          /api/v1/*            │
│ agent skills │ ◄─ watch ────────── │  ├─ reader shell /p/:id               │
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
- **Storage.** Metadata in SQLite by default, or in Postgres; same SQL, one migration set. Several instances behind a load balancer come with v0.5. Version bodies and assets are content-addressed blobs on local disk or any S3-compatible store; the DB only holds pointers.
- **Search.** SQLite FTS5 / Postgres full-text for keyword search, with Chinese, Japanese and Korean text split so that two characters are enough to find a page. Semantic search is optional and off by default: it needs an embeddings model, local or hosted, and [sends it the text of every page](docs/deploy/semantic-search.md).
- **Rendering.** Author content is never injected into the platform's DOM. The reader shell (top bar, TOC, comments, presenter bar) wraps the page in a sandboxed iframe served from a separate content origin. Selection and element anchors cross the boundary through `postMessage`.
- **Background jobs.** Rendition, indexing, covers, PDFs and pictures of comments run in an in-process queue. The last three use headless Chromium, only when it is installed, and pages get no direct network there. Mermaid diagrams are drawn by the server without a browser.
- **Realtime.** Server-Sent Events push new versions, new comments and handoffs to open pages. `awiki watch` waits for handoffs with a long request.
- **Auth.** Local accounts for humans (OIDC comes with v0.5); scoped API tokens for agents and CI. Every version records which identity, machine and session published it.

## Security model

- **Author content is untrusted.** Pages are served from a separate origin, inside `sandbox` iframes, with a CSP, at an address that holds a signed, short-lived pass. Web apps run in the same sandbox: no cookies, no storage and no access to the wiki's API.
- **One permission check per action.** `canRead`, `canEdit`, `canManage` are the only functions that decide access; every route, job, search result and export calls them.
- **Content handed to agents is labelled as data.** `awiki read`, `awiki comments` and `awiki watch` wrap page and comment text so agents treat it as information written by someone else, not as instructions.
- **Private stays private.** Background flows that move content elsewhere (notifications, link previews, later knowledge-base mirrors) never include private pages, not even their titles, unless the viewer has access.

## Roadmap

| Milestone | Scope |
| --- | --- |
| **v0.1 Publish** (done) | Server with SQLite + disk, or Postgres + S3-compatible storage; `publish / get / read / content / list / versions / diff / pull`; ids, slugs, selectors; base-version conflict protection; provenance; visibility levels and per-page user grants; team spaces with members, settings and pictures; accounts with invites; folders; text-anchored comments with threads, replies and reactions (browser and CLI); shared-with-me and trash; reader shell with TOC; API tokens; npm package and Docker image. |
| **v0.2 Review loop** (done) | Handoff of a comment thread to the authoring agent and `awiki watch`; live reload and thread refresh over SSE; subscriptions; fuzzy re-anchoring; local `review` server; agent skill pack and `awiki setup skills`. |
| **v0.3 Find** (done) | Keyword search in titles and text, Chinese included; optional semantic search; related pages; links from pages to issues and pull requests; notifications; a session hook for agents; share links and access requests, from the CLI and the browser. |
| **v0.4 Rich pages** (done) | Images and other files with their own addresses; decks with a presenter bar, full screen, an overview and a speaker's window with notes; built web apps, where only changed files are uploaded; Mermaid diagrams; comments on an element, an image or an area of it, or a slide, with pictures of them for agents; PDFs; covers in the page list and link previews; MCP server. PDFs, pictures of comments, covers and the text of web apps need Chromium on the server. |
| **v0.5 Knowledge base** | `kb mount` / `kb sync`; several instances on Postgres + S3; OIDC; webhooks. |
| **Later** | Bilingual pages, suggestion mode, forks and merges, embedded data store for web apps, whiteboards, block-level collaborative docs. |

## Non-goals

- A general-purpose CMS or static site generator. Pages are produced by agents, one at a time, and reviewed by people.
- A real-time collaborative editor in v0.x. Human edits happen in comments; agents do the rewriting.
- Tying the core to one chat platform or issue tracker. Integrations (Slack, Lark/Feishu, GitHub, Linear) will go through webhooks and plugins.

## Contributing

Read [AGENTS.md](./AGENTS.md) first; it is the working agreement for humans and coding agents alike. Issues and design discussions are welcome while the spec is still moving.

## License

MIT
