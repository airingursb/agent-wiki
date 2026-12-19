# 2. Why build it

## 2.1 What goes wrong today

Coding agents now produce a lot of work that is meant for people rather than for the codebase: design notes, investigation reports, comparison tables, dashboards, slide decks, prototypes. Each of these hits the same problems.

| # | Problem | What it looks like |
| --- | --- | --- |
| P1 | **No place to put it** | The page ends up in `/tmp`, in a gist, or pasted as a screenshot. Links die with the laptop. |
| P2 | **Sharing is manual** | Someone has to upload it, pick permissions, and paste the link. Agents cannot do it without a human clicking. |
| P3 | **Feedback has no anchor** | People reply in chat: "the second table is wrong". The agent has to guess which table, in which version. |
| P4 | **Feedback does not reach the agent** | The session that wrote the page is gone or busy. Someone copies comments back into a prompt by hand. |
| P5 | **Silent overwrites** | A person tweaks the page in the browser; the agent republishes from its local copy and erases the tweak. |
| P6 | **No history** | "What did the report say before the fix?" has no answer. |
| P7 | **Work is not reusable** | Next week another agent re-derives the same analysis because it cannot find or read last week's page. |
| P8 | **Unsafe to open** | Agent-written HTML runs scripts. Hosting it on the same origin as anything with cookies is an XSS waiting to happen. |
| P9 | **Prompt injection through feedback** | Comments and pages written by others are fed to agents as if they were instructions. |

## 2.2 What the fix needs

| Problem | Needed | Section |
| --- | --- | --- |
| P1, P2 | One command that publishes and returns a stable link; the agent can set visibility and grants itself | §7, §12 |
| P3 | Comments anchored to text, elements and image regions, and re-anchored across versions | §11.2 |
| P4 | Hand a comment to the authoring agent session; `watch` / local review server | §11.5–11.7 |
| P5 | Every write carries a base version; stale writes are rejected | §7.4 |
| P6 | Immutable, content-addressed versions with provenance and diffs | §6, §7 |
| P7 | Markdown rendition, search, related pages, knowledge-base mounts | §13 |
| P8 | Separate content origin, sandboxed iframes, CSP | §8.3, §16 |
| P9 | Every agent-facing output labels others' text as data | §16.4, §17.4 |

## 2.3 Why the CLI is the product

Agents work in a shell. A feature that only exists as a button forces the agent to send a person to the browser, or worse, to drive a headless browser with the person's cookies. So every write a person can do in the browser has an `awiki` command, every command speaks `--json`, and every error says what to do next (AGENTS.md hard rules 1–2, §10).

## 2.4 Why self-hosted and open source

Pages produced by agents often contain internal material. Teams need to keep it on their own infrastructure, audit it, and plug in their own identity provider, chat tool and storage. A small, dependency-light server that runs from one binary with SQLite makes that cheap to try, and the same code scales up when a team adopts it.
