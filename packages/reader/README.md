# @awiki/reader

The browser side of reading a page (design §8.2–§8.5). It has two independent parts:

| Output | Runs on | What it does |
| --- | --- | --- |
| `dist/shell/` (Vite manifest + hashed JS/CSS) | app origin, `/p/:id` | Top bar, TOC and the sandboxed `<iframe>` around the page. Preact (D7). |
| `dist/bridge.js` (one IIFE, no dependencies) | content origin, inside the iframe | Reports headings, height and scroll to the shell; scrolls to a heading when asked. |

Build with `pnpm --filter @awiki/reader build`.

## Security rules

- The shell never inserts author HTML. Titles, names and heading text are rendered as text; a test fails on `innerHTML`, `dangerouslySetInnerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write` anywhere in `src/`.
- The iframe gets `sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads"`, never `allow-same-origin` (hard rule 7, tested).
- The shell accepts a `message` event only when `event.source` is its own iframe's `contentWindow`, then validates every field (`src/protocol.ts`). Author scripts share the iframe with the bridge and can forge anything, so messages only move the UI and never cause a write (D11).

The message table is in design §8.4.

## Shell input (server → shell)

The `/p/:id` route (comes with #29 / #8) serves an HTML page like:

```html
<div id="awiki-root"></div>
<script type="application/json" id="awiki-shell">{ …ShellInput… }</script>
<script type="module" src="/_reader/assets/main-<hash>.js"></script>
<link rel="stylesheet" href="/_reader/assets/main-<hash>.css">
```

The server finds the hashed file names in `dist/shell/.vite/manifest.json` under `src/shell/main.tsx`. The JSON must be escaped for a `<script>` element (at least `<` → `\u003c`). Its shape (`src/input.ts`):

```json
{
  "page": { "id": "pg_…", "title": "Q4 report", "address": "awiki://alice/q4", "visibility": "internal" },
  "version": { "id": "v_…", "number": 4, "created_at": 1766000000000, "author": { "handle": "alice", "display_name": "Alice" } },
  "content_url": "https://content.example.net/c/<pass>/index.html",
  "display": { "header": "full", "toc": "auto", "meta": "on" }
}
```

Invalid input shows "This page could not be loaded." Unknown or missing `display` keys fall back to the defaults in §8.5.

## Bridge injection (content origin)

The content origin inserts this at the start of `<head>` of every HTML body it serves:

```html
<script src="/_bridge.js" data-parent-origin="https://wiki.example.com"></script>
```

`data-parent-origin` is the app origin, used as the `postMessage` target. Without it, the bridge posts to `*`, which is acceptable because its messages carry only facts the page already has.
