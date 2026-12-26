# 14. Assets, slides, apps, PDF

## 14.1 Assets (v0.4)

Images, video and attachments used by pages (D44).

- **Upload**: `awiki asset put chart.png --page <page> [--alt "…"]` → `POST /assets?page=…&filename=…&alt=…` with the raw bytes (≤ 50 MiB) → `{ id: "ast_…", url: "/assets/ast_…", … }`. The type comes from the bytes. The same bytes on the same page give the same asset again.
- **Belonging**: an asset belongs to a page and is readable by that page's readers. One uploaded without a page is its owner's alone, until they publish a page that uses it; then it belongs to that page.
- **Reference** it from pages as `/assets/ast_…`. Publishing records which assets the version uses (`version_assets`), for those the publisher can read; the others come back as `missing_assets` and the CLI warns about them. When serving the page (§8.3), the references become `assets/ast_…` under the pass path, and the content origin serves exactly the recorded ones. So a page can show an image of another page its author can read, and nobody can name an id to see something that isn't theirs.
- **Inline image extraction**: `awiki publish` uploads `data:` images larger than 64 KiB in `src`, `poster` and CSS `url()` and puts their `/assets/…` address in the published body, so bodies stay small and images are cacheable (`--keep-inline-images` to skip). The local file isn't changed.
- **Delete**: soft; refused while a live version uses it (`conflict`, `details.referenced_by`). Older versions then show a missing image.
- **Quotas**: per space, 1 GiB personal and 5 GiB team, D18.
- **Reading back**: `awiki asset get <ast_> -o file`, or `awiki asset get --from <page> -o dir` for every asset a page's version uses, plus a `manifest.json`.
- **In the browser** assets can be seen, downloaded and deleted; uploading is for agents and the CLI.

## 14.2 Mermaid (v0.4)

Pages may contain `<pre class="mermaid">` or `<div class="mermaid">` (or either element with `data-awiki-mermaid`). The server draws them as inline SVG with [Pele](https://pele.run) (D43), in a worker thread, without a browser, and keeps the source in a `<details>` block below the diagram. Readers never see raw diagram source by accident; agents get the source as a `mermaid` code block in the rendition.

- **The stored body doesn't change.** Drawing happens when the content origin serves the page, and drawings are cached by diagram source, so hashes, diffs, `awiki pull` and the unchanged check (§7.7) see what the author wrote.
- **A diagram that can't be drawn** shows its source with one sentence naming the line, and gives an `invalid_diagram` check (§13.1). Publishing never fails because of a diagram.
- **Pages that load Mermaid themselves** (a script whose address or import names `mermaid`) are left alone.
- **Colours and fonts** default to the reader's blue. A page that declares a dark `color-scheme` gets the dark set (CSS `light-dark()`); any other page gets the light one on white, so a diagram stays readable. A page can set Pele's CSS variables (`--pele-bg`, `--pele-fg`, `--pele-accent`, …), and they win.
- **Limits**, per page: 100 diagrams and 10 MiB of SVG; per diagram: 50,000 characters, 5,000 edges, 1 MiB of SVG and 3 seconds. Past a limit the source is shown.

## 14.3 Slides (v0.4)

Detected by `isSlideDeck` (≥ 2 top-level `section.slide`). The reader adds a presenter bar: full-screen, overview grid, speaker view (notes from `<aside class="notes">`), per-slide links (`/p/pg_…#slide-3`). The bridge (§8.4) moves between slides by scrolling the iframe document to the n-th section and toggling a `data-awiki-present` attribute on `<html>`, so decks can style presentation mode with CSS. No framework is imposed on authors.

## 14.4 Web app pages (v0.4)

`awiki publish dist --app [--entry index.html] [--spa]` publishes a built directory.

1. The CLI hashes every file. Hidden files (names starting with `.`) are left out; a link that leaves the directory is an error.
2. `POST /blobs:check` says which of them still have to be sent; the CLI uploads only those (`PUT /blobs/:sha256`). The caller's own uploads of the last 7 days and files of the page's earlier versions count as there (D45).
3. The CLI publishes the **manifest** `{ entry, spa, files: { "index.html": { sha256 }, "assets/app-3f2a.js": … } }`. The server adds each file's size and type and stores it as the version's body, kind `app`. The rest is the same path as §7.3.

Limits (D18): 5,000 files, 50 MiB per file, 200 MiB per app. The files count against the space's quota, each once however many versions have it.

Serving: `/c/<pass>/` goes to the entry and `/c/<pass>/<path>` to the file. With `spa`, a page address that names no file shows the entry; a missing script or image is still a 404. Addresses from the root (`/assets/app.js`) in HTML and CSS are made relative when they name a file of the app; scripts are left alone, so `vite build --base=./` is the safe choice, and the CLI says so when the entry needs it.

The iframe sandbox and CSP are the same as for HTML pages. What that means for an app:

- No cookies, `localStorage` or `indexedDB` (opaque origin): state goes in memory, or later through the platform API below.
- Routes go in the hash (`#/settings`): the browser refuses `history.pushState` to another path here.
- The app can't read the wiki's cookies or call its API as the reader.

`awiki pull` doesn't bring an app back to a directory: the build comes from its source. On a conflict, look at `awiki versions`, then publish with `--base` or `--force`.

**Platform API for apps** (v0.5+, D24): the bridge exposes `window.awiki` inside the iframe:

```js
const me = await awiki.user();                 // { id, handle, display_name } or null
const db = await awiki.use("db");              // collections scoped to this page
await db.put("votes/alice", { choice: "B" });
```

Calls go over `postMessage` to the shell, which forwards them to the API with the viewer's session. The page declares capabilities at publish (`--capabilities db,user`) and a rule file (who may read/write which collection); the server enforces rules, never the app.

## 14.5 PDF export (v0.4)

`awiki pdf <page>` → `POST /pages/:id/pdf { version, paper, landscape }` → job → Chromium prints the content-origin URL (with a service pass) → PDF stored as a blob, cached by `(version, options)`. Text stays selectable. Any reader can export.

## 14.6 Covers (v0.4)

A `cover` job screenshots the first 1200×630 of each new version (Chromium), stored as an asset and used by link previews (§8.7) and lists. Pages can override with `<meta property="og:image" content="/assets/ast_…">`.

## 14.7 Headless Chromium

Used for app text extraction, PDF, covers. Runs in the job worker, at most 2 concurrent pages (initial), each with a fresh incognito context, no network except the content origin and allowed external hosts, 15 s timeout. Absent Chromium, those features return `unavailable` and the rest of the server works.
