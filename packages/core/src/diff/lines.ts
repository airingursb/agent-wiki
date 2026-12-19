/**
 * Splits text into lines that keep their terminators ("\n" or "\r\n"), so
 * joining the result gives back the input exactly and a missing final newline
 * is visible as a difference.
 */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) break;
    out.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** Maps lines to small integers so comparisons are cheap. Share one table across inputs. */
export class LineTable {
  private readonly ids = new Map<string, number>();

  intern(lines: readonly string[]): Int32Array {
    const out = new Int32Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      let id = this.ids.get(line);
      if (id === undefined) {
        id = this.ids.size;
        this.ids.set(line, id);
      }
      out[i] = id;
    }
    return out;
  }
}
