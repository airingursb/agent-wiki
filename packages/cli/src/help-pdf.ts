/** `--help` for `awiki pdf` (§14.5). */
export const PDF_HELP: Record<string, string> = {
  pdf: `Usage: awiki pdf <page> [--version <n|v_…>] [--paper a4|letter|slide] [--landscape] [--out <file>]

Saves a page as a PDF. The server prints it in a browser, so it looks as it
does in the reader and its text can be selected and searched. The first time
takes a few seconds; the same version and paper again come from a copy.

  --paper      a4 (default) or letter; slide decks default to slide, one slide
               per page, without speaker notes. An @page size in the page's own
               CSS wins.
  --landscape  Turn the paper
  --out <file> Where to save it (default ./<page id>.pdf)

A server without Chromium answers unavailable (exit 7), with
details.dependency "chromium" in --json.

Examples:
  awiki pdf ./report.html --out report.pdf --json
  awiki pdf pg_7f3k2m9qx0ab@2 --paper letter
`,
};
