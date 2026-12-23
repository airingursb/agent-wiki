/** `--help` for `awiki setup skills` (§17.2, #103). */

export const SETUP_HELP: Record<string, string> = {
  setup: `Usage: awiki setup skills [--agent claude|codex|cursor|all] [--dry-run] [--link] [--force]
       awiki setup hooks [--agent claude|codex|all] [--dry-run] [--uninstall]

skills: installs guides that teach coding agents to use awiki: awiki-publish,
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

hooks: adds a hook that runs when an agent session starts. If comment threads
were handed to you, the agent gets one line with their number and the command to
take one. Nothing people wrote is passed on, and with nothing waiting it prints
nothing. It is added to:

  claude   ~/.claude/settings.json (or in $CLAUDE_CONFIG_DIR)
  codex    ~/.codex/hooks.json (or in $CODEX_HOME); Codex asks you to trust it

The rest of these files stays as it is. --uninstall takes the hook out again.

Examples:
  awiki setup skills --dry-run --json
  awiki setup skills --agent claude
  awiki setup hooks --dry-run
  awiki setup hooks --uninstall
`,
  hook: `Usage: awiki hook session-start

What the hook from "awiki setup hooks" runs. Prints one line when comment
threads were handed to your agent, and nothing otherwise. It gives up after a
few seconds and never fails, so it can't hold up a session.

  --json  { "handoffs": <how many are waiting> }
`,
};
