import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  ApiError,
  listPages,
  type PageKind,
  type PageListQuery,
  type PageSummary,
  signOut,
} from "../shell/api.js";
import { Avatar } from "./Avatar.js";
import type { HomeInput } from "./input.js";

/**
 * The home page (design: "文档管理"): pages the viewer can read, by space,
 * newest first. Everything shown comes from `GET /api/v1/pages`, which filters
 * by permission before paginating (AGENTS.md hard rule 6). Titles and names are
 * rendered as text.
 */
export type View = { type: "all" } | { type: "mine" } | { type: "space"; name: string };

const KINDS: { value: PageKind | null; label: string }[] = [
  { value: null, label: "All" },
  { value: "html", label: "HTML" },
  { value: "md", label: "Markdown" },
  { value: "slides", label: "Slides" },
  { value: "app", label: "Apps" },
];

const KIND_TAG: Record<PageKind, string> = { html: "HTML", md: "MD", slides: "PPT", app: "APP" };

const VIS_LABEL: Record<PageSummary["visibility"], string> = {
  private: "Private",
  password: "Password",
  internal: "Internal",
  public: "Public",
};

/** The API query for a view, kind filter and search text. */
export function queryFor(view: View, kind: PageKind | null, q: string): PageListQuery {
  const query: PageListQuery = {};
  if (view.type === "mine") query.owner = "me";
  if (view.type === "space") query.space = view.name;
  if (kind) query.kind = kind;
  const text = q.trim();
  if (text) query.q = text.slice(0, 200);
  return query;
}

/** "5 min ago", "yesterday", or a date for anything older than a week. */
export function updatedLabel(ms: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ms);
  const min = Math.round(diff / 60_000);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (min < 1) return "just now";
  if (min < 60) return rtf.format(-min, "minute");
  const h = Math.round(min / 60);
  if (h < 24) return rtf.format(-h, "hour");
  const d = Math.round(h / 24);
  if (d < 7) return rtf.format(-d, "day");
  return new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });
}

/** The command an agent runs to add a page here. */
export function publishHint(view: View): string {
  return view.type === "space"
    ? `awiki publish report.html --space ${view.name}`
    : "awiki publish report.html";
}

function sameView(a: View, b: View): boolean {
  return a.type === b.type && (a.type !== "space" || a.name === (b as { name: string }).name);
}

function Icon({ d, size = 16 }: { d: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

const ICONS = {
  all: "M4 4h10l6 6v10H4zM14 4v6h6",
  mine: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 21a8 8 0 0 1 16 0",
  space: "M3 21V8l9-5 9 5v13M9 21v-6h6v6",
  team: "M16 11a4 4 0 1 0-8 0M3 21a9 9 0 0 1 18 0",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14M20 20l-3.5-3.5",
  term: "M4 17l6-5-6-5M12 19h8",
};

function AccountMenu({ me }: { me: HomeInput["me"] }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const out = async () => {
    try {
      await signOut();
      location.assign("/login");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't sign out. Try again.");
    }
  };
  return (
    <div class="awiki-account" ref={box}>
      <button
        type="button"
        class="awiki-avatar"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account: ${me.display_name}`}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
      >
        <Avatar name={me.display_name} handle={me.handle} url={me.avatar_url} />
      </button>
      {open && (
        <div class="awiki-account-menu" role="menu">
          <div class="who">
            <strong>{me.display_name}</strong>
            <span class="who-handle">
              @{me.handle}
              {me.role === "admin" ? " · Admin" : ""}
            </span>
          </div>
          {error && <p class="err">{error}</p>}
          <a role="menuitem" href="/account">
            Account settings
          </a>
          <button type="button" role="menuitem" onClick={() => void out()}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

export function Home({ input }: { input: HomeInput }) {
  const [view, setView] = useState<View>({ type: "all" });
  const [kind, setKind] = useState<PageKind | null>(null);
  const [q, setQ] = useState("");
  const [query, setQuery] = useState<PageListQuery>({});
  const [items, setItems] = useState<PageSummary[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  // Search waits for a pause in typing; view and kind apply at once.
  useEffect(() => {
    const t = setTimeout(() => setQuery(queryFor(view, kind, q)), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [view, kind, q]);

  const load = async (more: boolean) => {
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const page = await listPages({ ...query, ...(more && cursor ? { cursor } : {}) });
      if (id !== request.current) return; // a newer request replaced this one
      setItems((prev) => (more ? [...(prev ?? []), ...page.items] : page.items));
      setCursor(page.next_cursor);
    } catch (err) {
      if (id !== request.current) return;
      setError(err instanceof ApiError ? err.message : "Couldn't load pages.");
      if (!more) setItems([]);
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  // Reload only when the query changes (`load` reads it).
  useEffect(() => {
    void load(false);
  }, [query]);

  const nav = (v: View, label: string, icon: string) => {
    const on = sameView(view, v);
    return (
      <li>
        <button
          type="button"
          class={on ? "on" : undefined}
          aria-current={on ? "page" : undefined}
          onClick={() => setView(v)}
        >
          <Icon d={icon} />
          <span>{label}</span>
        </button>
      </li>
    );
  };

  const heading = view.type === "all" ? "All pages" : view.type === "mine" ? "My pages" : view.name;

  return (
    <div class="awiki-home">
      <header class="awiki-home-bar">
        <a class="brand" href="/">
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M4 4h10l6 6v10H4zM14 4v6h6M8 14h8M8 17h5" />
          </svg>
          agent-wiki
        </a>
        <label class="search">
          <Icon d={ICONS.search} />
          <input
            type="search"
            aria-label="Search pages"
            placeholder="Search pages"
            maxLength={200}
            value={q}
            onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
          />
        </label>
        <AccountMenu me={input.me} />
      </header>
      <div class="awiki-home-body">
        <nav class="awiki-home-nav" aria-label="Library">
          <ul>
            {nav({ type: "all" }, "All pages", ICONS.all)}
            {nav({ type: "mine" }, "My pages", ICONS.mine)}
          </ul>
          {input.spaces.length > 0 && (
            <>
              <h2>Spaces</h2>
              <ul>
                {input.spaces.map((s) => (
                  <Fragment key={s.name}>
                    {nav(
                      { type: "space", name: s.name },
                      s.name,
                      s.kind === "personal" ? ICONS.space : ICONS.team,
                    )}
                  </Fragment>
                ))}
              </ul>
            </>
          )}
        </nav>
        <main class="awiki-home-main">
          <h1>{heading}</h1>
          <fieldset class="kinds">
            <legend class="sr-only">Type</legend>
            {KINDS.map((k) => (
              <button
                type="button"
                key={k.label}
                aria-pressed={kind === k.value}
                onClick={() => setKind(k.value)}
              >
                {k.label}
              </button>
            ))}
            <span class="sort">Newest first</span>
          </fieldset>
          {error && (
            <p class="err" role="alert">
              {error}
            </p>
          )}
          {items && items.length > 0 && (
            <div class="table-box">
              <table class="pages">
                <thead>
                  <tr>
                    <th scope="col">Title</th>
                    <th scope="col">Who can open</th>
                    <th scope="col">Updated</th>
                    <th scope="col">Version</th>
                    <th scope="col">Owner</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <div class="title">
                          <span class={`kind kind-${p.kind}`} aria-hidden="true">
                            {KIND_TAG[p.kind]}
                          </span>
                          <span class="name">
                            <a href={`/p/${p.id}`}>{p.title}</a>
                            <span class="where">{p.space.name}</span>
                          </span>
                        </div>
                      </td>
                      <td>
                        <span class={`vis vis-${p.visibility}`}>{VIS_LABEL[p.visibility]}</span>
                      </td>
                      <td>
                        <time dateTime={new Date(p.updated_at).toISOString()}>
                          {updatedLabel(p.updated_at)}
                        </time>
                      </td>
                      <td>{p.live ? `v${p.live.number}` : "—"}</td>
                      <td>{p.owner.handle === input.me.handle ? "You" : p.owner.display_name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {items && items.length === 0 && !error && (
            <p class="empty">{q.trim() || kind ? "No pages match." : "No pages here yet."}</p>
          )}
          {items === null && <p class="empty">Loading…</p>}
          {cursor && (
            <button type="button" class="more" disabled={loading} onClick={() => void load(true)}>
              {loading ? "Loading…" : "Load more"}
            </button>
          )}
          <p class="hint">
            <Icon d={ICONS.term} />
            <span>Agents add pages with</span>
            <code>{publishHint(view)}</code>
          </p>
        </main>
      </div>
    </div>
  );
}
