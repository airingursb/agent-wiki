/**
 * Diff of two integer sequences (interned lines).
 *
 * Strategy, per range:
 * 1. trim the common prefix and suffix;
 * 2. if the range is large, split it on lines that occur exactly once on each
 *    side, in increasing order on both (patience anchors), and recurse;
 * 3. otherwise run Myers' O(ND) algorithm with a work budget;
 * 4. if the budget runs out, report the range as one replaced block.
 *
 * Every result is a correct diff (applying it to `a` gives `b`); it is
 * minimal whenever step 3 completes, which covers ordinary edits.
 */

/** A run of lines: equal on both sides, or a change (delete a-lines, insert b-lines). */
export interface DiffChunk {
  equal: boolean;
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** Below this many lines (both sides), skip patience anchoring and go straight to Myers. */
const SMALL_RANGE = 2_000;
/**
 * Deepest nesting of patience splits. Adversarial inputs can reveal one new
 * anchor per level; past this depth the range goes to the budgeted Myers
 * instead, so the call stack stays bounded whatever the input.
 */
const MAX_SPLIT_DEPTH = 32;
/** Largest edit distance Myers explores before giving up on a range. */
const MAX_EDITS = 2_000;
/** Snake steps Myers may take for one range before giving up. */
const MAX_WORK = 20_000_000;

type Seq = Int32Array;

class Builder {
  readonly chunks: DiffChunk[] = [];

  push(equal: boolean, aStart: number, aEnd: number, bStart: number, bEnd: number): void {
    if (aStart === aEnd && bStart === bEnd) return;
    const last = this.chunks[this.chunks.length - 1];
    if (last && last.equal === equal && last.aEnd === aStart && last.bEnd === bStart) {
      last.aEnd = aEnd;
      last.bEnd = bEnd;
      return;
    }
    this.chunks.push({ equal, aStart, aEnd, bStart, bEnd });
  }
}

export function diffSequences(a: Seq, b: Seq): DiffChunk[] {
  const out = new Builder();
  diffRange(a, 0, a.length, b, 0, b.length, out, 0);
  return out.chunks;
}

function diffRange(
  a: Seq,
  aLo: number,
  aHi: number,
  b: Seq,
  bLo: number,
  bHi: number,
  out: Builder,
  depth: number,
): void {
  let pre = 0;
  while (aLo + pre < aHi && bLo + pre < bHi && a[aLo + pre] === b[bLo + pre]) pre++;
  out.push(true, aLo, aLo + pre, bLo, bLo + pre);
  aLo += pre;
  bLo += pre;

  let suf = 0;
  while (aHi - suf > aLo && bHi - suf > bLo && a[aHi - suf - 1] === b[bHi - suf - 1]) suf++;
  const sufA = aHi - suf;
  const sufB = bHi - suf;

  if (aLo === sufA || bLo === sufB) {
    out.push(false, aLo, sufA, bLo, sufB);
  } else if (
    sufA - aLo + (sufB - bLo) <= SMALL_RANGE ||
    depth >= MAX_SPLIT_DEPTH ||
    !splitOnAnchors(a, aLo, sufA, b, bLo, sufB, out, depth)
  ) {
    if (!myers(a, aLo, sufA, b, bLo, sufB, out)) out.push(false, aLo, sufA, bLo, sufB);
  }

  out.push(true, sufA, aHi, sufB, bHi);
}

/** Patience anchoring. Returns false when there are no anchors (caller falls back to Myers). */
function splitOnAnchors(
  a: Seq,
  aLo: number,
  aHi: number,
  b: Seq,
  bLo: number,
  bHi: number,
  out: Builder,
  depth: number,
): boolean {
  // count[id] = [occurrences in a, position in a, occurrences in b, position in b]
  const seen = new Map<number, [number, number, number, number]>();
  for (let i = aLo; i < aHi; i++) {
    const id = a[i] as number;
    const s = seen.get(id);
    if (s) s[0]++;
    else seen.set(id, [1, i, 0, -1]);
  }
  for (let j = bLo; j < bHi; j++) {
    const s = seen.get(b[j] as number);
    if (!s) continue;
    s[2]++;
    s[3] = j;
  }
  const pairs: [number, number][] = [];
  for (const [ca, pa, cb, pb] of seen.values()) if (ca === 1 && cb === 1) pairs.push([pa, pb]);
  if (pairs.length === 0) return false;
  pairs.sort((x, y) => x[0] - y[0]);

  // Longest increasing subsequence of b-positions (patience sorting).
  const tails: number[] = []; // index into pairs of the smallest tail of each length
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let p = 0; p < pairs.length; p++) {
    const bp = (pairs[p] as [number, number])[1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((pairs[tails[mid] as number] as [number, number])[1] < bp) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[p] = tails[lo - 1] as number;
    tails[lo] = p;
  }
  const anchors: [number, number][] = [];
  for (let p = tails[tails.length - 1] as number; p !== -1; p = prev[p] as number) {
    anchors.push(pairs[p] as [number, number]);
  }
  anchors.reverse();

  let ai = aLo;
  let bi = bLo;
  for (const [pa, pb] of anchors) {
    diffRange(a, ai, pa, b, bi, pb, out, depth + 1);
    out.push(true, pa, pa + 1, pb, pb + 1);
    ai = pa + 1;
    bi = pb + 1;
  }
  diffRange(a, ai, aHi, b, bi, bHi, out, depth + 1);
  return true;
}

/** Myers' greedy algorithm with a trace for backtracking. Returns false over budget. */
function myers(
  a: Seq,
  aLo: number,
  aHi: number,
  b: Seq,
  bLo: number,
  bHi: number,
  out: Builder,
): boolean {
  const n = aHi - aLo;
  const m = bHi - bLo;
  const maxD = Math.min(n + m, MAX_EDITS);
  const offset = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  const trace: Int32Array[] = []; // trace[d][k + d] = furthest x on diagonal k after d edits
  let work = 0;
  let found = -1;

  for (let d = 0; d <= maxD && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number))
          ? (v[offset + k + 1] as number)
          : (v[offset + k - 1] as number) + 1;
      let y = x - k;
      const x0 = x;
      while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
        x++;
        y++;
      }
      work += 1 + x - x0;
      v[offset + k] = x;
      if (x >= n && y >= m) found = d;
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (work > MAX_WORK) return false;
  }
  if (found < 0) return false;

  // Backtrack from (n, m) to (0, 0), collecting chunks in reverse.
  const rev: DiffChunk[] = [];
  const emit = (equal: boolean, x0: number, x1: number, y0: number, y1: number) => {
    if (x0 !== x1 || y0 !== y1) {
      rev.push({ equal, aStart: aLo + x0, aEnd: aLo + x1, bStart: bLo + y0, bEnd: bLo + y1 });
    }
  };
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prevV = trace[d - 1] as Int32Array; // index k + (d - 1)
    const at = (k: number) => prevV[k + d - 1] as number;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    // One insert (down from k + 1) or one delete (right from k - 1), then a diagonal run to (x, y).
    const startX = prevK === k + 1 ? prevX : prevX + 1;
    const startY = startX - k;
    emit(true, startX, x, startY, y);
    emit(false, prevX, startX, prevY, startY);
    x = prevX;
    y = prevY;
  }
  emit(true, 0, x, 0, y);
  for (let i = rev.length - 1; i >= 0; i--) {
    const c = rev[i] as DiffChunk;
    out.push(c.equal, c.aStart, c.aEnd, c.bStart, c.bEnd);
  }
  return true;
}
