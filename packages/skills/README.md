# Agent skills

Guides that teach coding agents to use the `awiki` CLI, in the `SKILL.md` format. `awiki setup skills` installs them (design §17.2). They ship inside the `awiki` npm package.

- One folder per skill: `SKILL.md` with `name` (the folder's name) and `description` in the front matter, longer material in `references/`.
- Every `awiki` command shown in a guide must exist, with those flags: `packages/cli/test/setup-skills.test.ts` parses them all.
- When you add or change a command, update the matching guide in the same PR.
