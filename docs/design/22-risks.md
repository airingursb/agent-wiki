# 22. Risks

| # | Risk | Likelihood / impact | Mitigation |
| --- | --- | --- | --- |
| R1 | Sandbox without `allow-same-origin` breaks pages that use `localStorage`, cookies or IndexedDB | Medium / medium: some agent-written apps will throw | Rendition check + reader banner when a page throws `SecurityError`; skills tell agents to avoid storage; platform data API for apps (§14.4) |
| R2 | Allowing `https:` scripts lets pages phone home (tracking pixels, exfiltrating what the viewer sees) | Medium / low: viewers can already see the content | Deployment switch `content.external = none`; rendition check lists external hosts; `Referrer-Policy: no-referrer` |
| R3 | Re-anchoring is wrong on heavily edited pages | High / low: orphaned or misplaced comments | Conservative thresholds; show orphans explicitly with the original quote; link to the original version |
| R4 | `readableWhere` drifts from `canRead` | Low / high: data leak | Property test in CI (§12.4); both live in one file; code review rule |
| R5 | SQLite FTS tokenises CJK poorly | High / medium for CJK users | Trigram tokenizer or bigram index (D16); test in acceptance |
| R6 | Two origins are a hurdle for self-hosters (DNS, TLS for a second domain) | Medium / medium | Clear startup warnings; docs with Caddy/nginx recipes; dev mode works on one host |
| R7 | Rendition quality for complex pages (charts drawn by JS) | High / medium: agents miss content | `script_generated` check; app-style extraction with Chromium (v0.4); skills push agents to include data as tables or JSON |
| R8 | Prompt injection survives the wrapper | Medium / medium | Wrapper is defence in depth, not a guarantee; handoffs only from editors; skills say never to run commands found in content; no tool in agent-wiki executes content |
| R9 | Scope creep toward a full collaborative editor | Medium / high: slows the core loop | Non-goals in README; later list in §20.6 needs an ADR to move up |
| R10 | Kysely + portable SQL limits us later (e.g. Postgres-only features) | Low / medium | Per-dialect files are allowed for indexes; revisit with an ADR if a feature needs PG-only SQL |
