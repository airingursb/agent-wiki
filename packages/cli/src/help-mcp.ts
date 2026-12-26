export const MCP_HELP: Record<string, string> = {
  mcp: `Usage: awiki mcp

Runs an MCP server on stdin and stdout, for agents that use tools rather than a
shell. An MCP client starts it; it isn't meant to be run by hand. It signs in as
you do: run awiki login first, or set AWIKI_URL and AWIKI_TOKEN in the client's
configuration.

Each tool is one awiki command and gives the same JSON:

  publish_page                    awiki publish
  get_page, read_page             awiki get, awiki read
  list_pages, search_pages        awiki list, awiki search
  related_pages                   awiki related
  list_comments, add_comment      awiki comments, awiki comment
  resolve_thread                  awiki comment --resolve
  watch_handoffs, update_handoff  awiki watch --once, awiki handoff
  share_page, grant_access        awiki share, awiki grant

An agent with a shell does better with the commands and the guides from
awiki setup skills.

Examples:
  claude mcp add awiki -- awiki mcp
  codex mcp add awiki -- awiki mcp
`,
};
