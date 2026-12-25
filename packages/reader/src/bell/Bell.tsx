import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { updatedLabel } from "../home/view.js";
import { ApiError, call } from "../shell/api.js";
import "./bell.css";

/**
 * The bell in the home page's and the reader's top bar (§15.4, D40): how many
 * notifications are unread, and the newest ones in a list. Opening it marks
 * what it shows as seen. Names, titles and excerpts are rendered as text.
 */
export interface Notification {
  id: string;
  kind: string;
  created_at: number;
  unread: boolean;
  page: { id: string; title: string };
  actor: { handle: string; display_name: string };
  thread: string | null;
  excerpt: string | null;
  handoff: { state: string } | null;
  version: { number: number } | null;
  scope: "read" | "edit" | null;
}
interface Page {
  items: Notification[];
  next_cursor: string | null;
  unread: number;
}

const POLL_MS = 60_000;

const access = (n: Notification) => (n.scope === "edit" ? "edit" : "read");
/** What the person did; the page's title follows. */
export function did(n: Notification): string {
  switch (n.kind) {
    case "mention":
      return "mentioned you on";
    case "reply":
      return "replied on";
    case "comment":
      return "commented on";
    case "resolved":
      return "resolved your thread on";
    case "handoff":
      return "handed your agent a thread on";
    case "handoff_result":
      return n.handoff?.state === "failed"
        ? "couldn't finish your handoff on"
        : "finished your handoff on";
    case "published":
      return `published v${n.version?.number ?? "?"} of`;
    case "shared":
      return access(n) === "edit" ? "invited you to edit" : "shared with you";
    case "access_request":
      return `asks to ${access(n)}`;
    default:
      return "updated";
  }
}

/** The page: at the thread when there is one, with the share menu open for an access request. */
export const linkTo = (n: Notification) => {
  const at = n.kind === "access_request" ? "share" : n.thread;
  return `/p/${encodeURIComponent(n.page.id)}${at ? `#${encodeURIComponent(at)}` : ""}`;
};

export function Bell() {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const isOpen = useRef(open);
  isOpen.current = open;

  const load = useCallback(async () => {
    try {
      const next = await call<Page>("GET", "/notifications?limit=20");
      // The open list stays as it is while it is being read.
      setPage((old) => (isOpen.current && old ? { ...old, unread: next.unread } : next));
      setError(null);
      return next;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load notifications.");
      return null;
    }
  }, []);

  // Now, once a minute while the tab is visible, and when it becomes visible again.
  useEffect(() => {
    void load();
    const visible = () => document.visibilityState === "visible";
    const timer = setInterval(() => visible() && void load(), POLL_MS);
    const onShow = () => visible() && void load();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const show = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    const next = await load();
    setOpen(true);
    const newest = next?.items[0];
    if (!newest || next.unread === 0) return;
    // Seen: the count goes, the dots stay until the list is opened again.
    const left = await call<{ unread: number }>("POST", "/notifications/read", {
      up_to: newest.created_at,
    }).catch(() => null);
    if (left) setPage((p) => p && { ...p, unread: left.unread });
  };

  const more = async () => {
    if (!page?.next_cursor) return;
    setBusy(true);
    try {
      const next = await call<Page>(
        "GET",
        `/notifications?limit=20&cursor=${encodeURIComponent(page.next_cursor)}`,
      );
      setPage({ ...next, items: [...page.items, ...next.items] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't load notifications.");
    }
    setBusy(false);
  };

  const unread = page?.unread ?? 0;
  return (
    <div class="awiki-bell" ref={box}>
      <button
        type="button"
        ref={button}
        aria-expanded={open}
        aria-label={
          unread ? `Notifications, ${unread >= 100 ? "99+" : unread} unread` : "Notifications"
        }
        title="Notifications"
        onClick={() => void show()}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M6 16V10a6 6 0 0 1 12 0v6l2 2H4zM10 21h4" />
        </svg>
        {unread > 0 && <span class="count">{unread >= 100 ? "99+" : unread}</span>}
      </button>
      {open && (
        <section class="awiki-bell-list" aria-label="Notifications">
          <h2>Notifications</h2>
          {error && (
            <p class="empty" role="alert">
              {error}
            </p>
          )}
          {page?.items.length === 0 && <p class="empty">Nothing yet.</p>}
          <ul>
            {page?.items.map((n) => (
              <li key={n.id}>
                <a href={linkTo(n)} class={n.unread ? "unread" : undefined}>
                  <span class="what">
                    <b>{n.actor.display_name}</b> {did(n)} <b>{n.page.title}</b>
                  </span>
                  {n.excerpt && <span class="excerpt">{n.excerpt}</span>}
                  <time dateTime={new Date(n.created_at).toISOString()}>
                    {updatedLabel(n.created_at)}
                  </time>
                </a>
              </li>
            ))}
          </ul>
          {page?.next_cursor && (
            <button type="button" class="more" disabled={busy} onClick={() => void more()}>
              Show older
            </button>
          )}
        </section>
      )}
    </div>
  );
}
