import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Bell } from "../bell/Bell.js";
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
import {
  KIND_TAG,
  type Layout,
  PageGrid,
  PageTable,
  savedLayout,
  saveLayout,
} from "./PageTable.js";
import { NewSpace, SpaceGear, SpaceIcon } from "./Spaces.js";
import { searchFor, TextMatches } from "./TextMatches.js";
import { TrashTable } from "./Trash.js";
import { agentHint, KINDS, queryFor, sameView, updatedLabel, type View } from "./view.js";

interface Note {
  text: string;
  /** Undoes what the note reports, e.g. restores a page just moved to the trash. */
  undo?: () => Promise<void>;
}

/**
 * The home page (design: "文档管理"): pages the viewer can read, by space,
 * newest first. Everything shown comes from `GET /api/v1/pages`, which filters
 * by permission before paginating (AGENTS.md hard rule 6). Titles and names are
 * rendered as text.
 */
export function Home({ input }: { input: HomeInput }) {
  const [view, setView] = useState<View>({ type: "all" });
  const [kind, setKind] = useState<PageKind | null>(null);
  const [layout, setLayout] = useState<Layout>(savedLayout);
  const Pages = layout === "grid" ? PageGrid : PageTable;
  const [q, setQ] = useState("");
  const [query, setQuery] = useState<PageListQuery>({});
  const [items, setItems] = useState<PageSummary[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const searchBox = useRef<HTMLInputElement>(null);
  /** Pages found by their text, null while that search runs. */
  const [inText, setInText] = useState<number | null>(0);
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

  // "/" goes to the search box, unless the key is being typed somewhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const at = e.target as HTMLElement | null;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (at?.closest?.("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      searchBox.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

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
  const hint = agentHint(view, personal, searchFor(query)?.q.replace(/["$`\\]/g, ""));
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
            ref={searchBox}
            aria-label="Search pages"
            placeholder="Search titles and text"
            maxLength={200}
            value={q}
            onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
          />
          {!q && (
            <span class="key" aria-hidden="true">
              /
            </span>
          )}
        </label>
        <Bell />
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
            {view.type !== "trash" && (
              <span class="layouts">
                {(["list", "grid"] as const).map((l) => (
                  <button
                    type="button"
                    key={l}
                    aria-pressed={layout === l}
                    aria-label={l === "list" ? "List" : "Grid"}
                    title={l === "list" ? "List" : "Grid"}
                    onClick={() => {
                      setLayout(l);
                      saveLayout(l);
                    }}
                  >
                    <Icon d={ICONS[l]} />
                  </button>
                ))}
              </span>
            )}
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
            <Pages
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
          {items && items.length === 0 && !error && (!searchFor(query) || inText === 0) && (
            <p class="empty">{emptyText}</p>
          )}
          {items === null && <p class="empty">Loading…</p>}
          {cursor && (
            <button type="button" class="more" disabled={loading} onClick={() => void load(true)}>
              {loading ? "Loading…" : "Load more"}
            </button>
          )}
          <TextMatches query={query} shown={new Set(items?.map((p) => p.id))} onCount={setInText} />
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
