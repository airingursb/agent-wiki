import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  ApiError,
  listPages,
  type PageKind,
  type PageListQuery,
  type PageSummary,
  restorePage,
} from "../shell/api.js";
import { AccountMenu } from "./AccountMenu.js";
import { FolderActions, FolderNav, useFolders } from "./Folders.js";
import { ICONS, Icon } from "./icons.js";
import type { HomeInput } from "./input.js";
import { KIND_TAG, PageTable } from "./PageTable.js";
import { NewSpace, SpaceGear, SpaceIcon } from "./Spaces.js";
import { TrashTable } from "./Trash.js";

/**
 * The home page (design: "文档管理"): pages the viewer can read, by space,
 * newest first. Everything shown comes from `GET /api/v1/pages`, which filters
 * by permission before paginating (AGENTS.md hard rule 6). Titles and names are
 * rendered as text.
 */
export type View =
  | { type: "all" }
  | { type: "mine" }
  | { type: "shared" }
  | { type: "trash" }
  | { type: "space"; name: string }
  | { type: "folder"; id: string; space: string; path: string };

const KINDS: { value: PageKind | null; label: string }[] = [
  { value: null, label: "All" },
  { value: "html", label: "HTML" },
  { value: "md", label: "Markdown" },
  { value: "slides", label: "Slides" },
  { value: "app", label: "Apps" },
];

/** The API query for a view, kind filter and search text. */
export function queryFor(view: View, kind: PageKind | null, q: string): PageListQuery {
  const query: PageListQuery = {};
  if (view.type === "mine") query.owner = "me";
  if (view.type === "shared") query.shared = "true";
  if (view.type === "trash") query.trash = "true";
  if (view.type === "space") query.space = view.name;
  if (view.type === "folder") query.folder = view.id;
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

/** What the hint under the list says: how an agent does the same thing. */
export function agentHint(view: View, personal?: string): { lead: string; cmd: string } {
  if (view.type === "shared") return { lead: "Agents list these with", cmd: "awiki list --shared" };
  if (view.type === "trash")
    return { lead: "Agents list and restore these with", cmd: "awiki list --trash" };
  return { lead: "Agents add pages with", cmd: publishHint(view, personal) };
}

/** The command an agent runs to add a page here. */
export function publishHint(view: View, personal?: string): string {
  if (view.type === "space") return `awiki publish report.html --space ${view.name}`;
  if (view.type === "folder") {
    const space = view.space === personal ? "" : ` --space ${view.space}`;
    return `awiki publish report.html --folder "${view.path}"${space}`;
  }
  return "awiki publish report.html";
}

function sameView(a: View, b: View): boolean {
  if (a.type === "space" && b.type === "space") return a.name === b.name;
  if (a.type === "folder" && b.type === "folder") return a.id === b.id;
  return a.type === b.type && a.type !== "space" && a.type !== "folder";
}

interface Note {
  text: string;
  /** Undoes what the note reports, e.g. restores a page just moved to the trash. */
  undo?: () => Promise<void>;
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
  const { folders, reload: reloadFolders } = useFolders(input.spaces.map((s) => s.name));
  const [note, setNote] = useState<Note | null>(null);
  // A note is about the view it was made in.
  useEffect(() => setNote(null), [view]);
  const personal = input.spaces.find((s) => s.kind === "personal")?.name;
  const editable = new Set(input.spaces.filter((s) => s.can_edit).map((s) => s.name));
  const targets = input.spaces.flatMap((s) => (s.can_edit ? (folders[s.name] ?? []) : []));
  const openFolder =
    view.type === "folder"
      ? ((folders[view.space] ?? []).find((f) => f.id === view.id) ?? null)
      : null;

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

  const nav = (
    v: View,
    label: string,
    icon: string | ComponentChildren,
    children?: ComponentChildren,
    extra?: ComponentChildren,
  ) => {
    const on = sameView(view, v);
    return (
      <li key={label} class={extra ? "has-extra" : undefined}>
        <button
          type="button"
          class={on ? "on" : undefined}
          aria-current={on ? "page" : undefined}
          onClick={() => setView(v)}
        >
          {typeof icon === "string" ? <Icon d={icon} /> : icon}
          <span>{label}</span>
        </button>
        {extra}
        {children}
      </li>
    );
  };

  const heading =
    view.type === "all"
      ? "All pages"
      : view.type === "mine"
        ? "My pages"
        : view.type === "shared"
          ? "Shared with me"
          : view.type === "trash"
            ? "Trash"
            : view.type === "space"
              ? (input.spaces.find((s) => s.name === view.name && s.kind === "team")?.title ??
                view.name)
              : (openFolder?.name ?? view.path.split("/").pop());
  const hint = agentHint(view, personal);
  const drop = (id: string) => setItems((prev) => prev?.filter((x) => x.id !== id) ?? prev);
  const onDeleted = (p: PageSummary) => {
    drop(p.id);
    setNote({
      text: `Moved “${p.title}” to the trash.`,
      undo: async () => {
        await restorePage(p.id);
        setNote({ text: `Restored “${p.title}”.` });
        void load(false);
      },
    });
  };
  const emptyText =
    q.trim() || kind
      ? "No pages match."
      : view.type === "trash"
        ? "Trash is empty."
        : view.type === "shared"
          ? "Nothing has been shared with you yet."
          : "No pages here yet.";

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
            {nav({ type: "shared" }, "Shared with me", ICONS.shared)}
          </ul>
          {input.spaces.length > 0 && (
            <>
              <div class="nav-head">
                <h2>Spaces</h2>
                {input.me.role !== "visitor" && (
                  <NewSpace
                    onCreated={(name) =>
                      location.assign(`/spaces/${encodeURIComponent(name)}/settings#members`)
                    }
                  />
                )}
              </div>
              <ul>
                {input.spaces.map((s) =>
                  nav(
                    { type: "space", name: s.name },
                    s.kind === "team" && s.title ? s.title : s.name,
                    <SpaceIcon kind={s.kind} url={s.avatar_url} />,
                    <FolderNav
                      space={s.name}
                      folders={folders[s.name] ?? []}
                      canEdit={s.can_edit}
                      openId={view.type === "folder" ? view.id : null}
                      onOpen={(f) =>
                        setView({ type: "folder", id: f.id, space: s.name, path: f.path })
                      }
                      onChanged={() => reloadFolders(s.name)}
                    />,
                    <SpaceGear
                      name={s.name}
                      label={s.kind === "team" && s.title ? s.title : s.name}
                    />,
                  ),
                )}
              </ul>
            </>
          )}
          <ul class="nav-end">{nav({ type: "trash" }, "Trash", ICONS.trash)}</ul>
        </nav>
        <main class="awiki-home-main">
          {view.type === "folder" && (
            <p class="crumbs">
              {view.space}
              {view.path.includes("/") ? ` / ${view.path.split("/").slice(0, -1).join(" / ")}` : ""}
            </p>
          )}
          <div class="head-row">
            <h1>{heading}</h1>
            {view.type === "folder" && openFolder && (
              <FolderActions
                folder={openFolder}
                canEdit={editable.has(view.space)}
                onRenamed={async (f) => {
                  await reloadFolders(view.space);
                  setView({ type: "folder", id: f.id, space: view.space, path: f.path });
                }}
                onDeleted={async () => {
                  await reloadFolders(view.space);
                  setView({ type: "space", name: view.space });
                }}
              />
            )}
          </div>
          {view.type === "trash" && (
            <p class="sub">Deleted pages stay here for 30 days, then they are removed for good.</p>
          )}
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
            <span class="sort">
              {view.type === "trash" ? "Newest deletion first" : "Newest first"}
            </span>
          </fieldset>
          {note && (
            <p class="note" role="status">
              {note.text}
              {note.undo && (
                <button
                  type="button"
                  class="undo"
                  onClick={() =>
                    note
                      .undo?.()
                      .catch((err) =>
                        setError(err instanceof ApiError ? err.message : "Couldn't undo."),
                      )
                  }
                >
                  Undo
                </button>
              )}
            </p>
          )}
          {error && (
            <p class="err" role="alert">
              {error}
            </p>
          )}
          {items && items.length > 0 && view.type === "trash" && (
            <TrashTable
              items={items}
              me={input.me.handle}
              kindTag={(p) => KIND_TAG[p.kind]}
              deletedLabel={(ms) => updatedLabel(ms)}
              onRestored={(p) => {
                drop(p.id);
                setNote({ text: `Restored “${p.title}”.` });
              }}
              onError={setError}
            />
          )}
          {items && items.length > 0 && view.type !== "trash" && (
            <PageTable
              items={items}
              me={input.me.handle}
              targets={targets}
              current={editable.has(openFolder?.space.name ?? "") ? openFolder : null}
              updatedLabel={(ms) => updatedLabel(ms)}
              onFolderChanged={(text) => {
                setNote({ text });
                if (view.type === "folder") void load(false);
              }}
              onDeleted={onDeleted}
              onError={setError}
            />
          )}
          {items && items.length === 0 && !error && <p class="empty">{emptyText}</p>}
          {items === null && <p class="empty">Loading…</p>}
          {cursor && (
            <button type="button" class="more" disabled={loading} onClick={() => void load(true)}>
              {loading ? "Loading…" : "Load more"}
            </button>
          )}
          <p class="hint">
            <Icon d={ICONS.term} />
            <span>{hint.lead}</span>
            <code>{hint.cmd}</code>
          </p>
        </main>
      </div>
    </div>
  );
}
