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
- **In the browser**, the page's ⋯ menu lists them with the versions that use each one. They can be seen and downloaded, and editors can delete those no version uses; uploading is for agents and the CLI.

## 14.2 Mermaid (v0.4)

Pages may contain `<pre class="mermaid">` or `<div class="mermaid">` (or either element with `data-awiki-mermaid`). The server draws them as inline SVG with [Pele](https://pele.run) (D43), in a worker thread, without a browser, and keeps the source in a `<details>` block below the diagram. Readers never see raw diagram source by accident; agents get the source as a `mermaid` code block in the rendition.

- **The stored body doesn't change.** Drawing happens when the content origin serves the page, and drawings are cached by diagram source, so hashes, diffs, `awiki pull` and the unchanged check (§7.7) see what the author wrote.
- **A diagram that can't be drawn** shows its source with one sentence naming the line, and gives an `invalid_diagram` check (§13.1). Publishing never fails because of a diagram.
- **Pages that load Mermaid themselves** (a script whose address or import names `mermaid`) are left alone.
- **Colours and fonts** default to the reader's blue. A page that declares a dark `color-scheme` gets the dark set (CSS `light-dark()`); any other page gets the light one on white, so a diagram stays readable. A page can set Pele's CSS variables (`--pele-bg`, `--pele-fg`, `--pele-accent`, …), and they win.
- **Limits**, per page: 100 diagrams and 10 MiB of SVG; per diagram: 50,000 characters, 5,000 edges, 1 MiB of SVG and 3 seconds. Past a limit the source is shown.

## 14.3 Slides (v0.4)

Detected by `isSlideDeck` (≥ 2 top-level `section.slide`). A deck opens as a page to scroll, with a bar at the bottom: previous and next, an overview of all slides, a link to this slide (`/p/pg_…#slide-3`) and Present. No framework is imposed on authors (D49).

- **Presenting** is full screen, one slide at a time, scaled to show all of it. The bridge (§8.4) sets `data-awiki-present` on `<html>` and `data-awiki-current` on the slide, which a deck can use in its CSS. The arrow keys, Space, Page Up/Down, Home and End move; G is the overview, S the speaker's window, C a comment, Esc leaves. The bar hides after 2 seconds.
- **Notes** come from `<aside class="notes">`. They are part of the page: everyone who can open it can read them. The slides leave them out, unless the deck's own CSS shows them while reading.
- **The speaker's window** (`/p/pg_…@4?speaker`) shows this slide, the next one, the notes and a timer. It follows the show and can move it. Most browsers leave full screen when it opens; the show goes on in the window, and the bar has a button for full screen again. On phones, the notes are under the slide instead.
- **Comments made while presenting** are anchored to the slide (`{"type": "slide", "index": 4}`, with a nested anchor when text on it was selected). Meanwhile only the number of other comments shows, never their words, because the audience sees the screen.
- **A new version** doesn't replace the slides in the middle of a show; it is offered afterwards.
- `awiki display --present off` takes the bar away.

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

**While it loads**, the reader says so; if the app fails before it shows anything, the reader names the error or the missing file, links to the version before, and offers editors to tell the author's agent (a comment with a handoff, §11.4).

**Platform API for apps** (v0.5+, D24): the bridge exposes `window.awiki` inside the iframe:

```js
const me = await awiki.user();                 // { id, handle, display_name } or null
const db = await awiki.use("db");              // collections scoped to this page
await db.put("votes/alice", { choice: "B" });
```

Calls go over `postMessage` to the shell, which forwards them to the API with the viewer's session. The page declares capabilities at publish (`--capabilities db,user`) and a rule file (who may read/write which collection); the server enforces rules, never the app.

## 14.5 PDF export (v0.4)

`awiki pdf <page> [--paper a4|letter|slide] [--landscape] [--out <file>]` → `POST /pages/:id/pdf { version, paper, landscape }` → job → Chromium prints the page as the content origin serves it → PDF stored as a blob, kept per version and options (`version_exports`). The same call says how far it is; `GET /pages/:id/pdf` gives the file. Text stays selectable, backgrounds are printed, and `@page` in the page's CSS wins over the paper size. Any reader can export.

The page's ⋯ menu has the same (Save as PDF); without Chromium on the server it offers the browser's own print dialog.

Slide decks print one slide per page on 13.33 × 7.5 in unless another paper is asked for.

## 14.6 Covers (v0.4)

A `cover` job screenshots the first 1200×630 of each new version (Chromium), stored as the version's export and used by link previews (§8.7) and lists (`Page.cover`). A page can name its own with `<meta property="og:image" content="/assets/ast_…">`; that works without Chromium. While a new version has no cover yet, lists show the one before. A version that is no longer live when its turn comes is skipped.

## 14.7 Headless Chromium

Used for app text extraction, PDF and covers, in the job worker (D47).

- **Finding it**: `chromium` / `AWIKI_CHROMIUM` is a path, `off`, or unset: then the usual names (`chromium`, `google-chrome`, …) are looked up. Without one, PDFs answer `unavailable`, apps have no text, pages have no covers unless they name one, and the rest of the server works.
- **Running it**: started when a job needs it and stopped after a minute without work; a fresh profile and a fresh context per page; 30 s per page.
- **Network**: none. Every request of the page is answered by the server: the content origin from the same code that serves it, and `https:` addresses by a fetch that only connects to public IP addresses (hard rule 7 applies to the server's own network too). With `content.external = none` those fail as they do for readers.
- **Sandbox**: pages run with the CSP `sandbox allow-scripts`, as in the reader, and Chromium's own sandbox is on. Where the container doesn't allow it, `chromium_sandbox = off` turns it off; run the server in a container of its own then.
- **Settling**: a page counts as loaded when the network has been quiet for half a second, or after 10 s.
