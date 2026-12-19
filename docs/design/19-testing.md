# 19. Testing

## 19.1 Layers

| Layer | What | How |
| --- | --- | --- |
| `core` unit | ids, selectors, errors, permissions, rendition, diff3, untrusted | Vitest; table tests; snapshot fixtures in `packages/core/test/fixtures/` |
| Permission equivalence | `canRead` ≡ `readableWhere` | Property test over random actors × pages in in-memory SQLite (§12.4) |
| Server | Every route | Real Hono app via `app.request`, in-memory SQLite, `MemoryBlobStore` or temp `DiskBlobStore`; no mocking of our own storage |
| Postgres | Same server suite | CI job with a Postgres service, `AWIKI_TEST_DATABASE_URL` |
| CLI | Commands end to end | Built binary against a test server on a random port; assert `--json` stdout, stderr error body, exit code |
| Reader | Shell + bridge | Playwright against a test server: anchors, re-anchoring, sandbox escape attempts |
| Security | §16.1 threats | A fixture page that tries T1/T2 attacks; tests assert they fail |

## 19.2 Rules

- New behaviour comes with tests; a bug fix comes with a test that failed before it.
- Browser tests live in `e2e/` (Playwright, Chromium). They start the built server through `@awiki/server/start` on free ports, so run `pnpm build` and then `pnpm test:e2e`; CI runs them in a separate `e2e` job. The first, `e2e/hostile-page.spec.ts`, is acceptance item 11.
- Contract tests: every route in `api/openapi.yaml` has at least one server test; every error code in `docs/errors.md` is produced by at least one test; every browser write route has a CLI command (`packages/server/test/fixtures/write-routes-cli.txt`, AGENTS.md hard rule 1).
- Concurrency: 20 concurrent publishes on the same base → exactly one succeeds and 19 get `conflict`; 20 concurrent `--force` publishes → 20 versions numbered without gaps or duplicates (invariant I1).

## 19.3 Acceptance

Milestone acceptance lists live in §21 (v0.1) and §20 (later), mapped to routes and tables in `docs/acceptance.md`.
