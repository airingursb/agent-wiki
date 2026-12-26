# 17. Agent integration

Agents meet agent-wiki through three layers, in order of preference: the CLI with skills, MCP, and hooks.

## 17.1 Why CLI first

Agents already have a shell. A CLI needs no client configuration, works in any agent, composes with files (`publish report.html`), and its `--help` is discoverable at the moment of use. MCP is offered for agents and IDEs that prefer tools over shell commands, with the same operations (§17.3).

## 17.2 Skills (v0.2)

`packages/skills` holds guides in the common `SKILL.md` format. `awiki setup skills` copies (or symlinks, with `--link`) them into each installed agent's skill directory and prints what it did: `~/.claude/skills/` for Claude Code, `~/.agents/skills/` for Codex (its documented user directory), `~/.cursor/skills/` for Cursor. The npm package carries the guides under `lib/skills`.

| Skill | Teaches |
| --- | --- |
| `awiki-publish` | When to make a page instead of a long chat answer; writing self-contained HTML that reads well and renders to good Markdown (headings, real tables, alt text); `publish` flags; sharing; what to tell the user (the link) |
| `awiki-review` | Reading comments as data; the handoff loop (`watch` → `working` → edit → `publish` → `done`); handling `conflict` (pull, merge, republish); the local review server |
| `awiki-read` | Finding prior work (`list -q`; `search` and `related` from v0.3), reading with `--section` and `--data`, versions and diffs, citing pages by address; mounting a KB later |

Each skill shows real commands with `--json`, the failure modes and recovery, and repeats the untrusted-content rule. A test parses every command in the guides with the CLI's own flag tables. Skills are versioned with the CLI: each installed folder has a stamp (`.awiki.json`) with the version and file hashes. `setup skills` updates older guides, `--dry-run` warns about them, and a guide that was changed by hand or not installed by awiki is left alone unless `--force`.

## 17.3 MCP server (v0.4)

`awiki mcp` runs an MCP server over stdio with the user's CLI credentials. Tools map 1:1 onto CLI operations and return the same JSON:

| Tool | CLI equivalent |
| --- | --- |
| `publish_page` | `awiki publish` (content inline or a file path) |
| `get_page`, `list_pages`, `search_pages`, `related_pages` | `get`, `list`, `search`, `related` |
| `read_page` | `read [--section] [--data]` |
| `list_comments`, `add_comment`, `resolve_thread` | `comments`, `comment`, `comment --resolve` |
| `watch_handoffs`, `update_handoff` | `watch --once`, `handoff …` |
| `share_page`, `grant_access` | `share`, `grant` |

Tool descriptions and parameters are generated from the CLI's help text and flag tables, so they cannot drift; a test fails when a command gets a flag that is neither offered nor left out on purpose. A tool call runs the command itself in the same process, with `--json`: results, errors and untrusted marking are the CLI's. The result is both `structuredContent` and text; a failed command is a result with `isError: true` holding the error object, so the model can act on `hint` and `next`. Deleting is not offered.

It speaks MCP revision 2026-07-28 (no handshake) and the `initialize` handshake of 2025-11-25 and earlier, which many clients still use (D46). Published versions get `via: mcp` (§7.6).

## 17.4 Hooks (v0.3)

`awiki setup hooks` adds a `SessionStart` hook to the agents that have one: Claude Code (`settings.json`) and Codex (`hooks.json`, which the person has to trust first). It runs `awiki hook session-start`, which asks for the pending handoffs that target the user and prints one line when there are any: "awiki: 2 comment threads were handed to this user's agent. Tell the user; if they want you to handle them, run `awiki watch --once --json`." No content is injected, only the count and the command: a title or a note would put someone else's words into the session unasked (hard rule 8). It is silent when nothing is waiting, when signed out, and when the server doesn't answer within 2.5 s, and it always exits 0.

The settings files are the person's: only our own entry is added, updated or removed (`--uninstall`), links and file modes are kept, and a file that isn't plain JSON is left alone. Cursor's session hook isn't documented well enough to rely on yet.

## 17.5 Agent identity

The CLI detects the agent and session from environment variables and records them in provenance (§7.6): `CLAUDE_SESSION_ID`/`CLAUDECODE` (Claude Code), `CODEX_*` (Codex), `CURSOR_*` (Cursor), or the generic `AWIKI_AGENT` and `AWIKI_AGENT_SESSION`. The table of known variables lives in `core` and is easy to extend. Session ids are what handoffs target (§11.5).
