# 10. The `awiki` CLI

## 10.1 Principles

1. **Parity**: every browser write has a command (AGENTS.md hard rule 1).
2. **Agent-usable**: `--json` everywhere; errors on stderr as the error body (§9.3); exit codes say what to do (§10.8); no prompts unless stdin is a TTY, and every prompt has a flag that skips it.
3. **Thin**: the CLI parses arguments, reads local state, calls the typed client from `core`, formats output. Business rules live on the server or in `core`.
4. **Help is documentation**: each leaf command's `--help` lists every flag, an example, and the `--json` shape, and is complete enough to copy from.

## 10.2 Command tree

Milestone in brackets. `<page>` is a selector (§5.3).

```text
awiki
├─ login [<url>] [--token <t>]                        [0.1]  browser approval flow, or paste a token
├─ logout · whoami                                    [0.1]
├─ token create --name <n> [--scope …] [--space …] [--expires 30d] · token ls · token revoke <tk_>   [0.1]
├─ profile set [--name <n>] [--avatar <file>|--no-avatar] · password · sessions ls · sessions revoke <ses_>|--all                 [0.1]  D30
├─ invite create [--role member] [--expires 7d] [--note …] · invite ls · invite revoke <inv_>     [0.1]  admins, D30
├─ invite accept <url> --handle <h> --name <n>        [0.1]  password prompted, or two lines on stdin
├─ publish <file|dir> | --stdin                       [0.1]  §10.4
├─ pull <page> [--out <file>] [--force]               [0.1]  §10.5
├─ get <page> · versions <page> · resolve <page>      [0.1]
├─ read <page> [--section <h>] [--data] [--check]     [0.1]  rendition (§13.1)
├─ content <page> [--version N] [--out f]             [0.1]
├─ diff <page> [--from N] [--to M] [--rendered]       [0.1]
├─ list [--space s] [--kind k] [--mine] [-q text]     [0.1]
├─ share <page> [--visibility v] [--password …] [--link read|edit]                  [0.1]
├─ grant <page> <user> --scope read|edit · ungrant <page> <user>                   [0.1]
├─ mv <page> [--slug s] [--space s] · delete <page> --yes · restore <page>          [0.1]
├─ open <page>                                        [0.1]  open in the browser
├─ space create <name> · space ls · space members <name> [--add u --role r] [--remove u]   [0.1/0.3]
├─ comments <page> [--open] [--images <dir>]          [0.1]  D32 (--images with assets, 0.4)
├─ comment <page> --body … [--quote …|--element …] [--parent cm_] [--resolve|--reopen|--delete cm_] [--note …] · comment edit <cm_> --body …   [0.1]  D32
├─ react <comment> <name> [--remove]                  [0.1]  D32; +1 -1 heart tada laugh confused eyes rocket check
├─ watch [--page <page>] [--timeout 25] [--once]      [0.2]  §11.6
├─ handoff <cm_> [--note …] · handoff ls [--role] [--state] [--page] · handoff show|claim <ho_> · handoff working|done|failed <ho_> [--note …] [--version N] [--keep-open] · comment … --handoff   [0.2]  §11.5
├─ review <file> [--port p] [--no-open] [--foreground] · review wait [--takeover] · review resolve <id…> · review status · review stop   [0.2]  §11.7
├─ subscribe <page> [--event …] · unsubscribe <page>  [0.2]
├─ display <page> [--header …] [--toc …] [--comments …] [--present …] [--meta …] [--reset]   [0.2]
├─ search "<query>" [--space] [--folder] [--kind] [--owner] [--limit]             [0.3]
├─ notifications [--unread] [--limit] [--cursor] · notifications read [--up-to <ms>]   [0.3]
├─ related <page> [--limit]                           [0.3]
├─ link <page> [--add rel=<url>] [--remove <url>] [--clear] · publish --link rel=<url> · list --link <url>   [0.3]
├─ folder ls|mkdir|add|remove|mv|rm "<path>" [--space s] · publish --folder "<path>"   [0.1]  D31
├─ share-link <page> [--scope] [--expires-in] [--max-uses] [--note] · share-link ls <page> · share-link revoke <sl_> · share-link redeem <url>   [0.3]
├─ access request <page> [--scope] [--message] · access pending [--page] · access decide <ar_> --approve|--reject [--scope]   [0.3]
├─ asset put <file> [--page p] [--alt …] · asset ls [--page p] · asset get <ast_> [-o] · asset get --from <page> [-o dir] · asset rm <ast_>   [0.4]
├─ pdf <page> [-o out.pdf] [--version N] [--paper A4] [--landscape]              [0.4]
├─ mcp                                                [0.4]  §17.3
├─ kb mount <space|folder> <dir> · kb sync [<dir>] · kb ls · kb unmount <dir>     [0.5]  §13.5
├─ setup skills [--agent claude|codex|cursor|all] [--dry-run] [--link] [--force]   [0.2]  §17.2
├─ setup hooks [--agent claude|codex|all] [--dry-run] [--uninstall] · hook session-start   [0.3]  §17.4
└─ server [--data dir] [--port p] [--content-port p] [--config file]             [0.1]  §18
```

## 10.3 Configuration and local state

| What | Where | Notes |
| --- | --- | --- |
| Config | `$XDG_CONFIG_HOME/awiki/config.json` (`~/.config/awiki/…`; `%APPDATA%\awiki` on Windows) | Servers, default server, output preferences |
| Credentials | OS keychain when available; else `credentials.json` next to config, mode `0600` | One token per server |
| Bindings | `$XDG_STATE_HOME/awiki/bindings.json` (`~/.local/state/awiki/…`) | §10.5 |
| Base copies | `$XDG_STATE_HOME/awiki/base/<sha256>` | Bodies of last-seen versions, for 3-way merges (§10.5) |
| Env overrides | `AWIKI_URL`, `AWIKI_TOKEN`, `AWIKI_AGENT_SESSION`, `AWIKI_JSON=1`, `NO_COLOR` | Env wins over config; useful in CI and agent sandboxes |

Which server a command talks to: a URL selector's origin → `--server` → `AWIKI_URL` → default server in config.

## 10.4 `awiki publish`

```text
awiki publish report.html                      # create, or update if report.html is bound
awiki publish report.html --title "Q4" --space team --slug q4 --visibility internal --note "first draft"
cat out.html | awiki publish --stdin --page pg_…   # update a page from stdin (needs --base or a binding)
awiki publish dist --app --entry index.html    # web app (v0.4)
```

Steps:

1. Read the file; if HTML, move inline `data:` images > 64 KiB to assets (v0.4; `--keep-inline-images` to skip).
2. Look up the binding for the file's real path (§10.5). Bound → update that page with `base_version` = binding's version; unbound → create (unless `--page`).
3. Collect provenance (§7.6).
4. Send with a fresh `Idempotency-Key`; retry transient failures with the same key (§10.7).
5. On success, write the binding (`page`, `version`, `sha256`) and keep a base copy.
6. Print the URL (human) or the response (`--json`).

On `409 conflict` it prints the error with `next` commands and exits 6. `--force` publishes anyway; `--dry-run` shows what would happen (create vs update, base, kind, title, size) without writing.

## 10.5 Bindings, pull and merging

A **binding** maps a local file to a page:

```json
{ "/Users/alice/work/report.html": { "server": "https://wiki.example.com", "page": "pg_7f3k2m9qx0ab", "version": { "id": "v_…", "number": 4 }, "sha256": "…", "updated_at": 1766140000000 } }
```

Bindings are keyed by real path, stored outside the file (the file stays clean) and outside the repo (they are per machine). A file selector (`./report.html`) resolves through this map.

`awiki pull <page>`:

| Local state | Result |
| --- | --- |
| No local file, or `--out` new path | Write the live version, bind it |
| Local file unchanged since binding (sha matches) | Overwrite with live, update binding |
| Local file changed, live unchanged | Nothing to pull; say so |
| Both changed | Try a 3-way text merge (base copy, local, live). Clean → write merged file, set binding base to live, tell the user to review and publish. Conflicts → write `report.html` with conflict markers **only with `--merge`**; by default write `report.live.html` next to it and exit 6 with instructions |
| `--force` | Overwrite local with live |

The 3-way merge is line-based (`diff3`) and lives in `core` so the local review server and MCP can reuse it (D15). API: `merge3(base, ours, theirs, { labels, style })` → `{ clean, text, conflicts }` in `core/src/diff/`, next to `diffLines` and `unifiedDiff` (also used by `GET /pages/:id/diff`). Conflicts use diff3-style markers (with the base section) by default; `pull` labels them with the file name, the base version and the live version.

## 10.6 Output

- Human output is short: one line per result, URL last so terminals make it clickable.
- `--json` prints exactly one JSON value on stdout (or JSON lines for streaming commands like `watch`), nothing else.
- Text written by others (page bodies, comments, titles from other users) is wrapped with `wrapUntrusted` in human output and marked with `untrustedField` in JSON (§16.4).

## 10.7 Retries and timeouts

- Retries: up to 3 attempts with jittered backoff (0.5 s, 2 s, 5 s) for network errors, `429`, `502–504` from anything that isn't the wiki, and errors with `retryable: true`; always with the same idempotency key.
- Default request timeout 30 s; `watch` and `review wait` use long polls with their own `--timeout`.

## 10.8 Exit codes

| Code | Meaning | Error codes |
| --- | --- | --- |
| 0 | Success (including `unchanged`) | |
| 1 | Internal or unexpected error | `internal` |
| 2 | Bad usage or arguments | `invalid_argument` |
| 3 | Not signed in / token invalid | `unauthenticated` |
| 4 | Not allowed | `forbidden` |
| 5 | Not found or gone | `not_found`, `gone` |
| 6 | Conflict: pull and retry | `conflict` |
| 7 | Retryable: rate limited or unavailable | `rate_limited`, `unavailable` |
| 8 | Timed out waiting (`watch`, `review wait`) with nothing to do | |
| 9 | `awiki server verify` found damaged or missing data | `verify_failed` |

The full table lives in `docs/errors.md`.
