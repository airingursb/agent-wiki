/**
 * Search tokens (§6.5, D16). Text becomes ASCII tokens that both SQLite and
 * Postgres index without a tokenizer of their own:
 *
 * - a word (letters and digits) is one token, lower case, accents removed;
 * - a run of Chinese, Japanese, Korean or another script written without
 *   spaces becomes overlapping pairs of characters, then its last character.
 *
 * Queries go through the same code, so a query of two characters is one pair
 * and a longer one a phrase of pairs, which matches exactly the substring.
 */

/** Scripts written without spaces, and Hangul, whose words carry endings. */
const JOINED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}ー]/u;
const WORD = /[\p{L}\p{N}\p{M}]/u;

/** Longer words are cut, in the text and in queries alike. */
const MAX_WORD = 40;
/** A query uses at most this many terms. */
const MAX_TERMS = 12;

export interface SearchToken {
  token: string;
  /** `[start, end)` in the source text, in UTF-16 units. */
  start: number;
  end: number;
}

const hex = (c: string) => (c.codePointAt(0) as number).toString(16).padStart(5, "0");
const joinedToken = (chars: string) => `c${Array.from(chars, hex).join("")}`;
const wordToken = (chars: string) =>
  `w${Array.from(chars, (c) => (/[a-z0-9]/.test(c) ? c : `u${hex(c)}`)).join("")}`;

interface Char {
  /** What the character counts as: folded, possibly several or none. */
  folded: string;
  start: number;
  end: number;
}
interface Run {
  joined: boolean;
  chars: Char[];
}

/** Words and joined runs, in order. */
function* runs(text: string): Generator<Run> {
  let run: Run | null = null;
  let at = 0;
  for (const c of text) {
    const start = at;
    at += c.length;
    const compat = c.normalize("NFKC");
    const joined = JOINED.test(compat);
    if (!joined && !WORD.test(compat)) {
      if (run) yield run;
      run = null;
      continue;
    }
    if (run && run.joined !== joined) {
      yield run;
      run = null;
    }
    run ??= { joined, chars: [] };
    const folded = joined
      ? compat
      : c
          .normalize("NFKD")
          .replace(/[^\p{L}\p{N}]/gu, "")
          .toLowerCase();
    run.chars.push({ folded, start, end: at });
  }
  if (run) yield run;
}

function wordOf(run: Run): SearchToken | null {
  const word = Array.from(run.chars.map((c) => c.folded).join(""))
    .slice(0, MAX_WORD)
    .join("");
  if (!word) return null;
  return {
    token: wordToken(word),
    start: (run.chars[0] as Char).start,
    end: (run.chars[run.chars.length - 1] as Char).end,
  };
}

/** Every token of `text` with where it came from. */
export function* searchTokens(text: string): Generator<SearchToken> {
  for (const run of runs(text)) {
    if (!run.joined) {
      const word = wordOf(run);
      if (word) yield word;
      continue;
    }
    for (let i = 0; i < run.chars.length; i++) {
      const a = run.chars[i] as Char;
      const b = run.chars[i + 1];
      yield {
        token: joinedToken(a.folded + (b?.folded ?? "")),
        start: a.start,
        end: b?.end ?? a.end,
      };
    }
  }
}

/** What is stored in `search_chunks.terms`. */
export function indexTerms(text: string): string {
  const out: string[] = [];
  for (const t of searchTokens(text)) out.push(t.token);
  return out.join(" ");
}

/** One thing a page must contain: tokens in a row, or tokens starting with `tokens[0]`. */
export interface QueryTerm {
  tokens: string[];
  prefix: boolean;
}

/** The terms of a query, each once. Empty when it holds no letters or digits. */
export function queryTerms(query: string): QueryTerm[] {
  const out = new Map<string, QueryTerm>();
  for (const run of runs(query)) {
    let term: QueryTerm;
    if (run.joined) {
      const chars = run.chars.map((c) => c.folded);
      term =
        chars.length === 1
          ? { tokens: [joinedToken(chars[0] as string)], prefix: true }
          : {
              tokens: chars.slice(1).map((c, i) => joinedToken((chars[i] as string) + c)),
              prefix: false,
            };
    } else {
      const word = wordOf(run);
      if (!word) continue;
      // One letter would match half of all words from their start.
      term = { tokens: [word.token], prefix: word.token.length > 2 };
    }
    out.set(term.tokens.join(" "), term);
    if (out.size >= MAX_TERMS) break;
  }
  return [...out.values()];
}

/** The term as an FTS5 query. Tokens are ASCII letters and digits, so nothing needs escaping. */
export function fts5Query(term: QueryTerm): string {
  return term.prefix ? `${term.tokens[0]}*` : `"${term.tokens.join(" ")}"`;
}

/** The term as a Postgres `tsquery`. */
export function tsQuery(term: QueryTerm): string {
  return term.prefix ? `${term.tokens[0]}:*` : term.tokens.join(" <-> ");
}

interface Match {
  term: number;
  start: number;
  end: number;
}

function matches(text: string, terms: readonly QueryTerm[]): Match[] {
  const tokens = [...searchTokens(text)];
  const out: Match[] = [];
  tokens.forEach((t, i) => {
    terms.forEach((term, n) => {
      const first = term.tokens[0] as string;
      if (term.prefix) {
        if (!t.token.startsWith(first)) return;
        // One character of a pair: only that character matched.
        const end = first.startsWith("c") ? t.start + charLength(text, t.start) : t.end;
        out.push({ term: n, start: t.start, end });
      } else if (term.tokens.every((want, k) => tokens[i + k]?.token === want)) {
        out.push({
          term: n,
          start: t.start,
          end: (tokens[i + term.tokens.length - 1] as SearchToken).end,
        });
      }
    });
  });
  return out;
}

const charLength = (text: string, at: number) =>
  (text.codePointAt(at) as number) > 0xffff ? 2 : 1;

export interface Snippet {
  text: string;
  /** `[start, end)` offsets into `text`. */
  highlights: [number, number][];
}

/** The part of `text` that shows the most terms, about `max` characters, on one line. */
export function searchSnippet(text: string, terms: readonly QueryTerm[], max = 240): Snippet {
  const line = text.replace(/\s+/g, " ").trim();
  const found = matches(line, terms).sort((a, b) => a.start - b.start || b.end - a.end);
  // The window that starts a little before some match and covers the most different terms.
  const lead = Math.floor(max / 6);
  let best = { from: 0, count: -1 };
  for (const m of found) {
    const from = Math.max(0, Math.min(m.start - lead, line.length - max));
    const seen = new Set(
      found.filter((x) => x.start >= from && x.end <= from + max - 2).map((x) => x.term),
    );
    if (seen.size > best.count) best = { from, count: seen.size };
  }
  let from = best.from;
  let to = Math.min(line.length, from + max - 2);
  if (from > 0) from = wordStart(line, from);
  if (to < line.length) to = wordEnd(line, to);
  const before = from > 0 ? "…" : "";
  const highlights: [number, number][] = [];
  for (const m of found) {
    if (m.start < from || m.end > to) continue;
    const start = m.start - from + before.length;
    const end = m.end - from + before.length;
    const last = highlights[highlights.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else highlights.push([start, end]);
  }
  return { text: `${before}${line.slice(from, to)}${to < line.length ? "…" : ""}`, highlights };
}

/** Moves a cut to the next space nearby, else off the middle of a surrogate pair. */
function wordStart(line: string, at: number): number {
  const space = line.indexOf(" ", at);
  if (space !== -1 && space - at < 20) return space + 1;
  return isLow(line, at) ? at + 1 : at;
}
function wordEnd(line: string, at: number): number {
  const space = line.lastIndexOf(" ", at);
  if (space !== -1 && at - space < 20) return space;
  return isLow(line, at) ? at - 1 : at;
}
const isLow = (s: string, at: number) => /[\udc00-\udfff]/.test(s[at] ?? "");
