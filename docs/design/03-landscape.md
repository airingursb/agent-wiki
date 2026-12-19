# 3. Compared with what exists

## 3.1 Table

| Option | Good at | Missing for this loop |
| --- | --- | --- |
| **Notion / Confluence / Google Docs** | Human editing, comments, permissions | Agents cannot publish arbitrary HTML; APIs are block-based and lossy; no "hand this comment to the agent"; hosted |
| **GitHub Pages / static hosting** | Free, durable URLs | No comments, no per-page permissions, needs a repo and a build; publishing from an agent means git commits |
| **Gists / pastebins** | One command to share | No rendering of HTML (or unsafe rendering), no anchored comments, no versions people can review |
| **Hosted AI artifacts** (chat-product artifacts) | Instant rendering of agent HTML | Live inside one vendor's chat product; limited review workflow; not self-hostable; can't be searched by other agents |
| **Wiki engines** (Wiki.js, BookStack, Outline) | Structured docs, search | Human-first editors, Markdown-only or WYSIWYG, no sandboxed HTML/app pages, no agent loop |
| **Design review tools** (Figma comments, Markup.io) | Pin comments on pixels | Not for HTML pages produced by agents; no CLI |

## 3.2 What agent-wiki takes from each

- From docs tools: anchored comments, threads, resolve/reopen, visibility levels, grants, access requests.
- From static hosting: stable URLs, immutable versions, "publish is one command".
- From AI artifacts: arbitrary HTML/app pages rendered safely, slides detection.
- From wiki engines: spaces, folders, full-text search, knowledge-base export.
- From design review tools: element and image-region comments.

## 3.3 What is new

1. **The handoff loop**: a comment can be routed to the agent session that wrote the page, which reports progress and resolves it (§11.5).
2. **Conflict-safe republish from a local file**: the CLI binds local files to pages and refuses to overwrite web edits it has not seen (§7.4, §10.5).
3. **One Markdown rendition per version**, used by search, `awiki read`, related pages and knowledge-base mounts, so every page kind is readable by other agents (§13.1).
4. **Agent-facing outputs mark untrusted content** consistently (§16.4).
