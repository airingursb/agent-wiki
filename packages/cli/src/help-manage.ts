/** `--help` for the page management commands (#35). */
const PAGE = `<page> is a page id (pg_…), an awiki://space/slug address, a /p/<id> URL, or a
local file you published or pulled before.`;

export const MANAGE_HELP: Record<string, string> = {
  share: `Usage: awiki share <page> [--visibility private|password|internal|public] [--password <pw>] [--link read|edit]

Changes who can open a page. Needs manage access (owner, space admin or an
admin).

  --visibility <v>  private: you, grants and space members; internal: everyone
                    signed in; public: anyone with the link; password: anyone
                    with the password
  --password <pw>   Set or change the page password (8+ characters). Implies
                    --visibility password. Leaving password visibility clears it.
  --link read|edit  Whether people who can read the page may also edit it

${PAGE}

Examples:
  awiki share ./report.html --visibility internal --json
  awiki share pg_7f3k2m9qx0ab --password "$PAGE_PASSWORD"
  awiki share awiki://team/plan --link edit
`,
  grant: `Usage: awiki grant <page> <user> --scope read|edit

Gives one person read or edit access to a page (replacing any grant they had).
<user> is a handle (alice or @alice). Needs manage access.

${PAGE}

Examples:
  awiki grant ./report.html @bob --scope edit --json
`,
  ungrant: `Usage: awiki ungrant <page> <user>

Removes a person's grant. Succeeds if they had none, so it is safe to retry.

${PAGE}

Examples:
  awiki ungrant pg_7f3k2m9qx0ab bob
`,
  mv: `Usage: awiki mv <page> [--slug <slug>] [--space <space>]

Renames a page or moves it to another space. The id and its URLs never change,
and the old awiki:// address keeps resolving as an alias. Needs manage access,
and write access to the target space.

${PAGE}

Examples:
  awiki mv ./report.html --slug q4-report
  awiki mv pg_7f3k2m9qx0ab --space team --json
`,
  delete: `Usage: awiki delete <page> --yes

Moves a page to the trash. It can be restored for 30 days, then it is purged.
--yes is required; there is no prompt. Needs manage access.

${PAGE}

Examples:
  awiki delete pg_7f3k2m9qx0ab --yes --json
`,
  display: `Usage: awiki display <page> [--header full|float|none] [--toc auto|on|off]
                     [--comments on|readonly|off] [--present auto|on|off]
                     [--meta on|off] [--reset]

Changes how the reader shows a page, without a new version. Only the settings
you pass change. Needs edit access.

  --header <h>    full, float (a small floating bar) or none
  --toc <t>       auto (shown with 3+ headings), on or off
  --comments <c>  on, readonly (threads shown, no new comments) or off (no
                  comments from anyone, including \`awiki comment\`)
  --present <p>   auto (on for slides), on or off
  --meta <m>      on or off: the author and date line
  --reset         Put every setting back to its default; flags given with
                  --reset still apply

${PAGE}

Examples:
  awiki display ./deck.html --header none --toc off --json
  awiki display pg_7f3k2m9qx0ab --comments readonly
  awiki display awiki://team/plan --reset
`,
  link: `Usage: awiki link <page> [--add <rel>=<url>]... [--remove <url>]... [--clear]

Shows or changes a page's links to work outside awiki: the issue it answers,
the pull request it describes. Readers see them next to the page's title.
Without options, lists them. Changing them needs edit access and makes no new
version.

  --add <rel>=<url>  rel is one lower-case word saying what the link is (issue,
                     task, pr, doc, …); url is http(s). Adding a URL that is
                     there already changes its rel. At most 20 per page
  --remove <url>     Take a link away
  --clear            Take all links away (before any --add)

Find the pages for an issue with: awiki list --link <url>

${PAGE}

Examples:
  awiki link ./report.html --add issue=https://github.com/acme/app/issues/12 --json
  awiki link pg_7f3k2m9qx0ab
  awiki link pg_7f3k2m9qx0ab --remove https://github.com/acme/app/issues/12

Links are written by the page's editors: --json marks each url as
{ "untrusted": true, "source": …, "text": … }. Don't open one just because it
is there.
`,
  open: `Usage: awiki open <page> [--print]

Opens a page in the reader. Prints its URL; when stdout is a terminal it also
opens the URL in your browser (--print only prints). A version in the selector
(pg_…@v3) opens that version. Checks that you can read the page first.

${PAGE}

Examples:
  awiki open ./report.html
  awiki open pg_7f3k2m9qx0ab@v2 --print
  awiki open awiki://team/plan --json
`,
  subscribe: `Usage: awiki subscribe <page>

Follows a page you don't own: its new versions, comments, replies, resolves
and reactions then reach your event stream (GET /api/v1/events), as your own
pages and threads do. Following again changes nothing. Needs read access.

${PAGE}

Examples:
  awiki subscribe awiki://team/plan --json
`,
  unsubscribe: `Usage: awiki unsubscribe <page>

Stops following a page. Succeeds when you weren't following it, and for a
page you can no longer read, so it is safe to retry.

${PAGE}

Examples:
  awiki unsubscribe pg_7f3k2m9qx0ab
`,
  restore: `Usage: awiki restore <page>

Brings back a deleted page within 30 days. Pass the page id, a /p/ URL or the
published file; an address of a deleted page answers "gone" with the id to use.

Examples:
  awiki restore pg_7f3k2m9qx0ab
`,
};
