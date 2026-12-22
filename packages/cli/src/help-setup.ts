/** `--help` for `awiki setup skills` (§17.2, #103). */

export const SETUP_HELP: Record<string, string> = {
  setup: `Usage: awiki setup skills [--agent claude|codex|cursor|all] [--dry-run] [--link] [--force]

Installs guides that teach coding agents to use awiki: awiki-publish,
awiki-review and awiki-read. Without --agent, for every supported agent found
on this computer:

  claude   ~/.claude/skills (or $CLAUDE_CONFIG_DIR/skills)
  codex    ~/.agents/skills
  cursor   ~/.cursor/skills

Run it again after updating awiki to update the guides. A guide you changed,
or one awiki did not install, is left alone with a warning.

  --agent <name>  Only this agent, even if it isn't found; all for every one
  --dry-run       Show what would happen, and which guides are out of date
  --link          Link to the guides inside this awiki instead of copying, so
                  they always match it
  --force         Replace changed or foreign guides too

Examples:
  awiki setup skills --dry-run --json
  awiki setup skills --agent claude
`,
};
