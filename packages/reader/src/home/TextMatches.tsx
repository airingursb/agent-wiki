import { useEffect, useRef, useState } from "preact/hooks";
import {
  ApiError,
  type PageListQuery,
  type SearchHit,
  type SearchQuery,
  searchText,
} from "../shell/api.js";
import { KIND_TAG } from "./PageTable.js";
import "./search.css";

/**
 * Pages whose text matches the search box, under the list of title matches
 * (§13.3): the section and the words around the match. From `GET /search`,
 * which ranks and counts only pages the viewer can read. All of it is text
 * people wrote, rendered as text.
 */

/** The same scope for `/search`, or null where it has none (shared, trash) or nothing is typed. */
export function searchFor(q: PageListQuery): SearchQuery | null {
  if (!q.q || q.shared || q.trash) return null;
  const { q: text, space, folder, owner, kind } = q;
  return {
    q: text,
    ...(space ? { space } : {}),
    ...(folder ? { folder } : {}),
    ...(owner ? { owner } : {}),
    ...(kind ? { kind } : {}),
  };
}

/** A snippet as plain and marked parts. */
export function parts(s: NonNullable<SearchHit["snippet"]>): { text: string; on: boolean }[] {
  const out: { text: string; on: boolean }[] = [];
  let at = 0;
  for (const [start, end] of s.highlights) {
    if (start > at) out.push({ text: s.text.slice(at, start), on: false });
    out.push({ text: s.text.slice(start, end), on: true });
    at = end;
  }
  if (at < s.text.length) out.push({ text: s.text.slice(at), on: false });
  return out;
}

const STEP = 10;

export function TextMatches(props: {
  query: PageListQuery;
  /** Pages in the list above; they aren't repeated here. */
  shown: ReadonlySet<string>;
  /** Tells the page how many there are, null while loading, for its empty text. */
  onCount: (n: number | null) => void;
}) {
  const [found, setFound] = useState<{ items: SearchHit[]; more: boolean } | null>(null);
  const [limit, setLimit] = useState(STEP);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const query = searchFor(props.query);
  const key = JSON.stringify(query);

  useEffect(() => setLimit(STEP), [key]);
  useEffect(() => {
    const id = ++request.current;
    setError(null);
    if (!query) {
      setFound({ items: [], more: false });
      return;
    }
    if (limit === STEP) setFound(null);
    searchText({ ...query, limit }).then(
      (r) => id === request.current && setFound(r.body),
      (err) => {
        if (id !== request.current) return;
        setError(err instanceof ApiError ? err.message : "Couldn't search page text.");
        setFound({ items: [], more: false });
      },
    );
  }, [key, limit]);

  const items = found?.items.filter((h) => !props.shown.has(h.page.id)) ?? [];
  const count = found ? items.length : null;
  useEffect(() => props.onCount(count), [count]);

  if (error) {
    return (
      <p class="err" role="alert">
        {error}
      </p>
    );
  }
  if (items.length === 0) return null;
  return (
    <section class="text-matches" aria-labelledby="text-matches">
      <h2 id="text-matches">In page text</h2>
      <ul>
        {items.map((h) => (
          <li key={h.page.id}>
            <span class={`kind kind-${h.page.kind}`} aria-hidden="true">
              {KIND_TAG[h.page.kind]}
            </span>
            <div>
              <a href={`/p/${h.page.id}`}>{h.page.title}</a>
              <span class="where">
                {h.page.space.name}
                {h.heading && ` · ${h.heading}`}
              </span>
              {h.snippet && (
                <p>
                  {parts(h.snippet).map((x, i) => (x.on ? <mark key={i}>{x.text}</mark> : x.text))}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>
      {found?.more && limit < 50 && (
        <button type="button" class="more" onClick={() => setLimit(50)}>
          Show more
        </button>
      )}
    </section>
  );
}
