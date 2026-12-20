import { useState } from "preact/hooks";
import "./trash.css";
import { ApiError, deletePage, type PageSummary, restorePage } from "../shell/api.js";

/**
 * Trash (D34): "Move to trash" on a row the viewer manages, and the Trash view,
 * where deleted pages wait 30 days before they are removed for good. Both use
 * the same routes as `awiki delete` and `awiki restore`. Titles are text.
 */

const DAY = 24 * 60 * 60 * 1000;

/** "today", "tomorrow", "in 12 days". */
export function purgeLabel(purgeAt: number, now: number = Date.now()): string {
  const days = Math.max(0, Math.ceil((purgeAt - now) / DAY));
  if (days === 0) return "today";
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(days, "day");
}

const message = (err: unknown, fallback: string) =>
  err instanceof ApiError ? err.message : fallback;

const TRASH_ICON = "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3";

/** The row button that moves a page to the trash; only for pages the viewer manages. */
export function TrashButton(props: {
  page: PageSummary;
  onDeleted: (page: PageSummary) => void;
  onError: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  if (!props.page.permissions?.manage) return null;
  return (
    <button
      type="button"
      class="row-menu-btn"
      disabled={busy}
      aria-label={`Move ${props.page.title} to the trash`}
      title="Move to trash"
      onClick={async () => {
        setBusy(true);
        try {
          await deletePage(props.page.id);
          props.onDeleted(props.page);
        } catch (err) {
          props.onError(message(err, "Couldn't move the page to the trash."));
        } finally {
          setBusy(false);
        }
      }}
    >
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d={TRASH_ICON} />
      </svg>
    </button>
  );
}

/** The Trash view's table: when each page was deleted, when it goes, and Restore. */
export function TrashTable(props: {
  items: PageSummary[];
  me: string;
  kindTag: (p: PageSummary) => string;
  deletedLabel: (ms: number) => string;
  onRestored: (page: PageSummary) => void;
  onError: (text: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <div class="table-box">
      <table class="pages trash">
        <thead>
          <tr>
            <th scope="col">Title</th>
            <th scope="col">Deleted</th>
            <th scope="col">Removed for good</th>
            <th scope="col">Owner</th>
            <th scope="col">
              <span class="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {props.items.map((p) => (
            <tr key={p.id}>
              <td>
                <div class="title">
                  <span class={`kind kind-${p.kind}`} aria-hidden="true">
                    {props.kindTag(p)}
                  </span>
                  <span class="name">
                    <span class="deleted-title">{p.title}</span>
                    <span class="where">{p.space.name}</span>
                  </span>
                </div>
              </td>
              <td>
                {p.deleted_at ? (
                  <time dateTime={new Date(p.deleted_at).toISOString()}>
                    {props.deletedLabel(p.deleted_at)}
                  </time>
                ) : (
                  "—"
                )}
              </td>
              <td>
                {p.purge_at ? (
                  <time dateTime={new Date(p.purge_at).toISOString()}>
                    {purgeLabel(p.purge_at)}
                  </time>
                ) : (
                  "—"
                )}
              </td>
              <td>{p.owner.handle === props.me ? "You" : p.owner.display_name}</td>
              <td class="row-actions wide">
                <button
                  type="button"
                  class="restore"
                  disabled={busy === p.id}
                  aria-label={`Restore ${p.title}`}
                  onClick={async () => {
                    setBusy(p.id);
                    try {
                      await restorePage(p.id);
                      props.onRestored(p);
                    } catch (err) {
                      props.onError(message(err, "Couldn't restore the page."));
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  Restore
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
