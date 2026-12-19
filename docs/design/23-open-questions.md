# 23. Open questions

Questions without a recommendation yet. Questions with a recommendation are in `docs/DECISIONS.md`.

| # | Question | Notes |
| --- | --- | --- |
| Q1 | Should `internal` also include visitors invited to at least one space? | Today: no (D8). Some teams treat contractors as insiders. Could be a deployment setting. |
| Q2 | Do we need page-level "editors" distinct from grants, e.g. co-owners who can manage? | A `manage` grant scope is easy to add; wait for demand. |
| Q3 | How should web edits beyond revert work before suggestion mode? | Options: raw HTML editor for owners; Markdown pages edited in a textarea; nothing until suggestions. |
| Q4 | Should renditions be computed synchronously on publish (simpler, slower publish) or always as a job? | Current design: job, with on-demand compute on first read. Rendition of a 1 MB page takes ~50 ms, so synchronous may be fine for v0.1. |
| Q5 | Where do review-server notes go when the page is later published? | D22 proposes `--with-review-notes`; maybe they should just be discarded. |
| Q6 | Is one personal space per user + team spaces enough, or do people need several personal spaces? | Folders may cover it. |
| Q7 | Licensing: MIT (current) or Apache-2.0 (patent grant, like hum)? | README and LICENSE say MIT today. |
| Q8 | Do we publish the server and CLI as one npm package (`awiki`) or two (`awiki` + `@awiki/server`)? | One package is simpler to install; server deps (better-sqlite3, Hono) weigh ~10 MB. Option: CLI lazily imports the server package (AGENTS.md allows `cli → server` for `awiki server`). |
