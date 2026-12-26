import type { TextAnchor } from "@awiki/core/anchors";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import type { Thread } from "./comments-api.js";
import { Icon } from "./Icon.js";
import { About } from "./Pick.js";
import { Composer, ThreadCard } from "./Thread.js";
import type { CommentsState } from "./useComments.js";

/**
 * The comments panel (§11.1, D32). Bodies, quotes and names are written by
 * other people and are rendered as text, never as HTML. The panel only offers
 * what `input.viewer` allows; the server re-checks every write.
 */

type Tab = "open" | "resolved";

/** Open threads in page order (positions from the bridge), page-wide ones first. */
function ordered(threads: Thread[], s: CommentsState): { shown: Thread[]; orphans: Thread[] } {
  const top = (t: Thread) => s.place?.top.get(t.id) ?? (t.anchor.type === "page" ? -1 : 1e12);
  const orphans = threads.filter((t) => s.place?.missing.has(t.id));
  const shown = threads.filter((t) => !s.place?.missing.has(t.id));
  shown.sort((a, b) => top(a) - top(b) || a.created_at - b.created_at);
  return { shown, orphans };
}

export function CommentsPanel({ s, input }: { s: CommentsState; input: ShellInput }) {
  const [tab, setTab] = useState<Tab>("open");
  // A thread that becomes active is shown, in whichever tab it is. Resolving it later doesn't
  // switch tabs.
  const shownFor = useRef<string | null>(null);
  const state = s.threads?.find((t) => t.id === s.active)?.state;
  useEffect(() => {
    if (!state || shownFor.current === s.active) return;
    shownFor.current = s.active;
    setTab(state);
  }, [s.active, state]);
  const all = (s.threads ?? []).filter((t) => !t.deleted || t.replies.some((r) => !r.deleted));
  const open = all.filter((t) => t.state === "open");
  const resolved = all.filter((t) => t.state === "resolved");
  const { shown, orphans } = ordered(tab === "open" ? open : resolved, s);
  const { viewer } = input;
  const readonly = input.display.comments === "readonly";
  const next = encodeURIComponent(`${location.pathname}${location.search}`);
  return (
    <aside class="awiki-comments" aria-label="Comments">
      <div class="awiki-comments-head">
        <div class="awiki-c-tabs" role="tablist">
          {(["open", "resolved"] as const).map((t) => (
            <button
              type="button"
              role="tab"
              key={t}
              aria-selected={tab === t}
              onClick={() => setTab(t)}
            >
              {t === "open" ? "Open" : "Resolved"}{" "}
              <span class="awiki-c-count">{(t === "open" ? open : resolved).length}</span>
            </button>
          ))}
        </div>
        <span class="awiki-comments-tools">
          {viewer.can_comment && (
            <button
              type="button"
              class="awiki-icon-btn"
              aria-label="Comment on a part of the page"
              title="Comment on a part of the page"
              aria-pressed={s.picking}
              onClick={() => (s.picking ? s.stopPick() : s.startPick())}
            >
              <Icon name="aim" />
            </button>
          )}
          <button
            type="button"
            class="awiki-icon-btn"
            aria-label="Close comments"
            onClick={() => {
              if (s.picking) s.stopPick();
              s.setOpen(false);
            }}
          >
            ✕
          </button>
        </span>
      </div>
      <div class="awiki-comments-body">
        {s.draft && (
          <div class="awiki-thread active awiki-draft">
            {s.draft.anchor && <About anchor={s.draft.anchor} local={Boolean(input.local)} />}
            <Composer
              placeholder={
                !s.draft.anchor
                  ? "Comment on the whole page"
                  : s.draft.anchor.type === "text"
                    ? "Comment on the selected text"
                    : "Comment on this part"
              }
              autoFocus
              cancel={s.cancelDraft}
              submit={(body) => s.actions.post(body, s.draft?.anchor ?? null)}
            />
          </div>
        )}
        {!s.draft && viewer.can_comment && tab === "open" && (
          <button
            type="button"
            class="awiki-c-btn awiki-page-comment"
            onClick={() => s.startDraft(null)}
          >
            Comment on the page
          </button>
        )}
        {!s.draft && !viewer.me && !readonly && (
          <p class="awiki-c-muted">
            <a href={`/login?next=${next}`}>Sign in</a> to comment.
          </p>
        )}
        {readonly && <p class="awiki-c-muted">Comments are closed on this page.</p>}
        {viewer.can_comment && tab === "open" && !s.draft && (
          <p class="awiki-c-hint">
            Select text to comment on it, or pick any part of the page with the crosshair.
          </p>
        )}
        {s.loadError && <p class="awiki-c-error">{s.loadError}</p>}
        {s.threads && shown.length === 0 && orphans.length === 0 && !s.draft && (
          <p class="awiki-c-empty">
            {tab === "open" ? "No open comments." : "Nothing resolved yet."}
          </p>
        )}
        {shown.map((t) => (
          <ThreadCard key={t.id} t={t} s={s} input={input} orphaned={false} />
        ))}
        {orphans.length > 0 && (
          <section class="awiki-orphans">
            <h3>No longer found in this version</h3>
            {orphans.map((t) => (
              <ThreadCard key={t.id} t={t} s={s} input={input} orphaned />
            ))}
          </section>
        )}
      </div>
    </aside>
  );
}

/** The "Comment" button over a text selection in the page. */
export function SelectionButton({
  s,
  frame,
  pick,
}: {
  s: CommentsState;
  frame: HTMLIFrameElement | null;
  pick: (anchor: TextAnchor) => void;
}) {
  const sel = s.selection;
  if (!sel || !frame) return null;
  const box = frame.getBoundingClientRect();
  const y = box.top + sel.rect.y - (s.scrollY - sel.scrollY);
  // Scrolled out of view: hide until the reader scrolls back or selects again.
  if (box.height > 0 && (y < box.top - 8 || y > box.bottom)) return null;
  const x = Math.min(
    Math.max(box.left + sel.rect.x + sel.rect.w / 2, box.left + 48),
    box.right - 48,
  );
  return (
    <button
      type="button"
      class="awiki-select-comment"
      style={{ left: `${x}px`, top: `${Math.max(box.top + 4, y - 40)}px` }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => pick(sel.anchor)}
    >
      Comment
    </button>
  );
}
