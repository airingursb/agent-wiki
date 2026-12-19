import { VERSION } from "@awiki/core";
import { MANAGE_HELP } from "./help-manage.js";
import { READ_HELP } from "./help-read.js";

export const MAIN_HELP = `awiki ${VERSION}: publish pages for humans to review

Usage: awiki <command> [options]

Commands:
  login <url>        Sign in to a server (browser approval, or --token)
  logout             Forget the stored token (--revoke also revokes it)
  whoami             Show who you are signed in as
  token              Create, list and revoke API tokens
  publish <file>     Publish a page, or a new version of a bound file
  pull <page>        Bring a local file up to the live version (merges local edits)
  get <page>         Show a page and one of its versions
  read <page>        Print a page as Markdown (--section, --data, --check)
  content <page>     Print or save the exact stored body of a version
  versions <page>    List a page's versions
  diff <page>        Diff two versions
  list               List pages you can read
  resolve <page>     Turn any page reference into its id, address and URL
  share <page>       Change visibility, password or link editing
  grant <page> <u>   Give someone read or edit access (ungrant removes it)
  mv <page>          Rename a page or move it to another space
  delete <page>      Move a page to the trash (--yes); restore <page> brings it back

More commands land milestone by milestone; see the README roadmap.

Options (every command):
  -h, --help         Show help for a command
      --json         Print one JSON value on stdout; errors as JSON on stderr
      --server <url> Server to use (default: AWIKI_URL, then the last login)
  -v, --version      Print the version

Environment: AWIKI_URL, AWIKI_TOKEN, AWIKI_AGENT_SESSION, XDG_CONFIG_HOME, XDG_STATE_HOME.
`;

export const COMMAND_HELP: Record<string, string> = {
  ...READ_HELP,
  ...MANAGE_HELP,
  login: `Usage: awiki login <url> [--token <token>] [--scopes <list>] [--no-browser]

Signs in and makes <url> the default server.

Without --token, opens a page in your browser that shows a short code; approve
it there and the CLI receives a token. No password passes through the CLI.
With --token (or for sandboxes without a browser), checks the token and stores it.

Options:
  --token <token>    Use an existing API token (awiki_…)
  --scopes <list>    Scopes to ask for, e.g. "read,write" (default: read write comment share)
  --no-browser       Print the approval URL instead of opening it

Examples:
  awiki login http://localhost:7420
  awiki login https://wiki.example.com --token "$AWIKI_TOKEN" --json
`,
  logout: `Usage: awiki logout [<url>] [--revoke]

Forgets the token stored for the server (default: the current server).

Options:
  --revoke           Revoke the token on the server first

Examples:
  awiki logout
  awiki logout https://wiki.example.com --revoke --json
`,
  whoami: `Usage: awiki whoami [--server <url>]

Shows the user, role, scopes and personal space for the current token.
Exits 3 when not signed in.

Examples:
  awiki whoami
  awiki whoami --json
`,
  token: `Usage: awiki token create --name <name> [--scopes <list>] [--space <space>] [--expires-in <30d|12h|90m> | --expires-at <date>]
       awiki token list [--limit <n>] [--cursor <cursor>]
       awiki token revoke <tk_…>

API tokens for agents and CI. A token's scopes cannot exceed your own.
The secret is printed once, on create.

Scopes: read, write, comment, share, tokens, admin.

Examples:
  awiki token create --name ci --scopes read,write --expires-in 90d --json
  awiki token list
  awiki token revoke tk_7f3k2m9qx0ab
`,
  publish: `Usage: awiki publish <file.html|file.md> [options]
       cat out.html | awiki publish --stdin [--page <page>] [options]

First publish of a file creates a page and binds the file to it. Publishing
a bound file again creates a new version on top of the version it is bound to;
if someone else published in between, it fails with exit code 6 instead of
overwriting their work. Unchanged content creates no version.

Options:
  --title <text>       Page title (default: from the page, then the file name)
  --note <text>        One line: what changed
  --space <space>      Space for a new page (default: your personal space)
  --slug <slug>        Address for a new page (default: from the title)
  --visibility <v>     private, internal or public
  --kind <kind>        html, md or slides (default: detected)
  --page <page>        Publish to this page (id, awiki://space/slug or URL)
  --base <version>     The version your file is based on (3, v3 or v_…)
  --force              Publish even if the page changed since your base (recorded)
  --dry-run            Show what would happen; publish nothing
  --provenance <mode>  default (hashed host, relative paths), full or none
  --stdin              Read the page from stdin

Exit codes: 0 ok (including unchanged), 2 bad arguments, 3 not signed in,
4 not allowed, 5 page not found, 6 conflict, 7 server busy or unreachable.

Examples:
  awiki publish report.html --title "Q4 latency report" --note "first draft"
  awiki publish report.html --note "address review comments" --json
  awiki publish report.html --force --note "overwrite after review"
`,
};
