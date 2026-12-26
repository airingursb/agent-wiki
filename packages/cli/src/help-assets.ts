/** `--help` for `awiki asset` (D44). */
export const ASSETS_HELP: Record<string, string> = {
  asset: `Usage: awiki asset put <file> [--page <page>] [--alt <text>] [--name <filename>]
       awiki asset ls [--page <page>] [--limit <n>] [--cursor <cursor>]
       awiki asset get <ast_…> [--out <file>]
       awiki asset get --from <page> [--out <dir>]
       awiki asset rm <ast_…>

Images, video and other files that pages use. Upload one, then use its address
in the page: <img src="/assets/ast_…" alt="…">. Whoever can read a page can see
the assets it uses.

  put    Uploads a file (≤ 50 MiB) and prints its id and address. With --page
         it belongs to that page. Without, only you can see it until you
         publish a page that uses it. The same file on the same page gives the
         same asset again.
  ls     Your uploads; with --page, the page's assets and whether the live
         version uses them.
  get    Details of one asset; --out saves the file. With --from, saves every
         asset a page's version uses (<page>@<n> for an older one) and a
         manifest.json, by default to ./<page id>-assets.
  rm     Deletes an asset. Refused (conflict, exit 6, details.referenced_by)
         while a live page uses it.

  --alt <text>   What the image shows, for people who can't see it

awiki publish does this by itself for images written into the HTML as data:
URIs larger than 64 KiB. It fails with payload_too_large, details.reason
"quota", when the space is full (1 GiB personal, 5 GiB team).

File names and alt texts are written by people: --json marks them
{ "untrusted": true, … }.

Examples:
  awiki asset put chart.png --page ./report.html --alt "p99 by week" --json
  awiki asset ls --page ./report.html --json
  awiki asset get --from pg_7f3k2m9qx0ab --out ./assets
  awiki asset rm ast_7f3k2m9qx0ab
`,
};
