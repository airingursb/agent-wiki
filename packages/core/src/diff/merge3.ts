import { LineTable, splitLines } from "./lines.js";
import { diffSequences } from "./sequence.js";

/**
 * Line-based three-way merge (diff3), used by `awiki pull` when both the local
 * file and the live version changed since the base the file was bound to
 * (design §10.5, D15).
 *
 * The inputs are split into stable chunks (unchanged on both sides) and
 * unstable chunks between them. An unstable chunk takes the side that changed;
 * if both sides made the same change it is taken once; otherwise it is a
 * conflict.
 */

export interface Merge3Options {
  /** Names written after the conflict markers. Default "ours", "base", "theirs". */
  labels?: { ours?: string; base?: string; theirs?: string };
  /** "diff3" (default) includes the base text in each conflict; "merge" leaves it out. */
  style?: "diff3" | "merge";
}

export interface MergeConflict {
  /** 1-based line in `text` where the conflict's `<<<<<<<` marker is. */
  line: number;
  ours: string;
  base: string;
  theirs: string;
}

export interface Merge3Result {
  clean: boolean;
  /** The merged text; contains conflict markers when not clean. */
  text: string;
  conflicts: MergeConflict[];
}

export function merge3(
  base: string,
  ours: string,
  theirs: string,
  options: Merge3Options = {},
): Merge3Result {
  const baseLines = splitLines(base);
  const oursLines = splitLines(ours);
  const theirsLines = splitLines(theirs);
  const table = new LineTable();
  const b = table.intern(baseLines);
  const o = table.intern(oursLines);
  const t = table.intern(theirsLines);

  const toOurs = matchMap(b, o);
  const toTheirs = matchMap(b, t);

  const labels = {
    ours: options.labels?.ours ?? "ours",
    base: options.labels?.base ?? "base",
    theirs: options.labels?.theirs ?? "theirs",
  };
  const withBase = (options.style ?? "diff3") === "diff3";

  const parts: string[] = [];
  const conflicts: MergeConflict[] = [];
  let lineNo = 1; // 1-based line number of the next line written
  const write = (s: string) => {
    if (s === "") return;
    parts.push(s);
    for (let i = s.indexOf("\n"); i !== -1; i = s.indexOf("\n", i + 1)) lineNo++;
  };
  // Inside a conflict, every block must end with a newline so markers stay on their own line.
  const block = (s: string) => (s === "" || s.endsWith("\n") ? s : `${s}\n`);

  const join = (lines: string[], from: number, to: number) => lines.slice(from, to).join("");
  const sameRange = (
    x: Int32Array,
    xs: number,
    xe: number,
    y: Int32Array,
    ys: number,
    ye: number,
  ) => {
    if (xe - xs !== ye - ys) return false;
    for (let i = 0; i < xe - xs; i++) if (x[xs + i] !== y[ys + i]) return false;
    return true;
  };

  let i = 0; // base
  let j = 0; // ours
  let k = 0; // theirs
  while (i < b.length || j < o.length || k < t.length) {
    // Stable run: base lines matched to the next lines on both sides.
    let run = 0;
    while (i + run < b.length && toOurs[i + run] === j + run && toTheirs[i + run] === k + run) {
      run++;
    }
    if (run > 0) {
      write(join(baseLines, i, i + run));
      i += run;
      j += run;
      k += run;
      continue;
    }

    // Unstable chunk up to the next base line matched on both sides (or the end).
    let ni = i;
    while (ni < b.length && (toOurs[ni] === -1 || toTheirs[ni] === -1)) ni++;
    const nj = ni < b.length ? (toOurs[ni] as number) : o.length;
    const nk = ni < b.length ? (toTheirs[ni] as number) : t.length;

    const oursSame = sameRange(o, j, nj, b, i, ni);
    const theirsSame = sameRange(t, k, nk, b, i, ni);
    if (oursSame) write(join(theirsLines, k, nk));
    else if (theirsSame || sameRange(o, j, nj, t, k, nk)) write(join(oursLines, j, nj));
    else {
      const c = {
        line: lineNo,
        ours: join(oursLines, j, nj),
        base: join(baseLines, i, ni),
        theirs: join(theirsLines, k, nk),
      };
      conflicts.push(c);
      write(`<<<<<<< ${labels.ours}\n`);
      write(block(c.ours));
      if (withBase) {
        write(`||||||| ${labels.base}\n`);
        write(block(c.base));
      }
      write("=======\n");
      write(block(c.theirs));
      write(`>>>>>>> ${labels.theirs}\n`);
    }
    i = ni;
    j = nj;
    k = nk;
  }

  return { clean: conflicts.length === 0, text: parts.join(""), conflicts };
}

/** For each line of `from`, the index of the line it is matched to in `to`, or -1. */
function matchMap(from: Int32Array, to: Int32Array): Int32Array {
  const map = new Int32Array(from.length).fill(-1);
  for (const c of diffSequences(from, to)) {
    if (!c.equal) continue;
    for (let x = c.aStart; x < c.aEnd; x++) map[x] = c.bStart + (x - c.aStart);
  }
  return map;
}
