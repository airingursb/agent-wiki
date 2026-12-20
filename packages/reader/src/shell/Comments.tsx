import { REACTION_EMOJI, REACTIONS, type ReactionName } from "@awiki/core/anchors";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import type { Comment, Thread } from "./comments-api.js";
import type { CommentsState } from "./useComments.js";

/**
 * The comments panel (§11.1, D32). Bodies, quotes and names are written by
 * other people and are rendered as text, never as HTML. The panel only offers
 * what `input.viewer` allows; the server re-checks every write.
 */

function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function quoteOf(t: Thread): string | null {
  const a = t.anchor.type === "slide" ? t.anchor.anchor : t.anchor;
  if (!a) return null;
  if (a.type === "text") return a.quote.exact;
  if (a.type === "element") return a.text ? `<${a.tag}> ${a.text}` : `<${a.tag}>`;
  if (a.type === "image") return `Image ${a.src}`;
  return null;
}

/** Textarea with Post / Cancel; ⌘/Ctrl+Enter posts. */
export function Composer({
  placeholder,
  submit,
  cancel,
  initial = "",
  label = "Comment",
  autoFocus = false,
}: {
  placeholder: string;
  submit: (body: string) => Promise<string | null>;
  cancel?: () => void;
  initial?: string;
  label?: string;
  autoFocus?: boolean;
}) {
  const [body, setBody] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) area.current?.focus();
  }, [autoFocus]);
  const go = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    const err = await submit(body);
    setBusy(false);
    setError(err);
    if (!err) setBody("");
  };
  return (
    <form
      class="awiki-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void go();
      }}
    >
      <textarea
        ref={area}
        value={body}
        placeholder={placeholder}
        maxLength={10_000}
        rows={3}
        onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void go();
          } else if (e.key === "Escape" && cancel) cancel();
        }}
      />
      {error && <p class="awiki-c-error">{error}</p>}
      <div class="awiki-composer-actions">
        {cancel && (
          <button type="button" class="awiki-c-btn" onClick={cancel}>
            Cancel
          </button>
        )}
        <button type="submit" class="awiki-c-btn primary" disabled={busy || !body.trim()}>
          {label}
        </button>
      </div>
    </form>
  );
}

function Reactions({ c, s, can }: { c: Comment; s: CommentsState; can: boolean }) {
  const [picking, setPicking] = useState(false);
  const toggle = async (name: ReactionName) => {
    setPicking(false);
    await s.actions.react(c, name);
  };
  return (
    <div class="awiki-reactions">
      {c.reactions.map((r) => (
        <button
          type="button"
          key={r.name}
          class={`awiki-reaction${r.mine ? " mine" : ""}`}
          disabled={!can}
          aria-pressed={r.mine}
          title={r.name}
          onClick={() => void toggle(r.name as ReactionName)}
        >
          {REACTION_EMOJI[r.name as ReactionName] ?? r.name} {r.count}
        </button>
      ))}
      {can && (
        <span class="awiki-react-add">
          <button
            type="button"
            class="awiki-reaction add"
            aria-label="Add reaction"
            aria-expanded={picking}
            onClick={() => setPicking(!picking)}
          >
            ☺+
          </button>
          {picking && (
            <span class="awiki-react-pick">
              {REACTIONS.map((n) => (
                <button type="button" key={n} title={n} onClick={() => void toggle(n)}>
                  {REACTION_EMOJI[n]}
                </button>
              ))}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

function CommentItem({
  c,
  s,
  input,
  canModerate,
}: {
  c: Comment;
  s: CommentsState;
  input: ShellInput;
  canModerate: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = input.viewer.me?.handle === c.author.handle;
  if (c.deleted) {
    return <div class="awiki-comment deleted">This comment was deleted.</div>;
  }
  return (
    <div class="awiki-comment">
      <div class="awiki-comment-head">
        <strong title={`@${c.author.handle}`}>{c.author.display_name}</strong>
        <time dateTime={new Date(c.created_at).toISOString()}>{when(c.created_at)}</time>
        {c.edited_at !== null && <span class="awiki-c-muted">(edited)</span>}
        {(mine || canModerate) && !editing && (
          <span class="awiki-comment-tools">
            {mine && (
              <button type="button" class="awiki-c-link" onClick={() => setEditing(true)}>
                Edit
              </button>
            )}
            <button
              type="button"
              class="awiki-c-link"
              onClick={async () => setError(await s.actions.remove(c.id))}
            >
              Delete
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <Composer
          placeholder="Edit your comment"
          initial={c.body}
          label="Save"
          autoFocus
          cancel={() => setEditing(false)}
          submit={async (body) => {
            const err = await s.actions.edit(c.id, body);
            if (!err) setEditing(false);
            return err;
          }}
        />
      ) : (
        <p class="awiki-comment-body">{c.body}</p>
      )}
      {error && <p class="awiki-c-error">{error}</p>}
      <Reactions c={c} s={s} can={input.viewer.can_comment} />
    </div>
  );
}

function ThreadCard({
  t,
  s,
  input,
  orphaned,
}: {
  t: Thread;
  s: CommentsState;
  input: ShellInput;
  orphaned: boolean;
}) {
  const [replying, setReplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const card = useRef<HTMLElement>(null);
  const active = s.active === t.id;
  useEffect(() => {
    if (active) card.current?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const { viewer } = input;
  const quote = quoteOf(t);
  const canState = viewer.can_edit || viewer.me?.handle === t.author.handle;
  const other = t.anchor_version && t.anchor_version.number !== input.version.number;
  return (
    <article
      ref={card}
      class={`awiki-thread${active ? " active" : ""}${t.state === "resolved" ? " resolved" : ""}`}
      // Keyboard users activate a thread by tabbing into it; the click is a shortcut.
      onClick={() => s.setActive(t.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target === e.currentTarget) s.setActive(t.id);
      }}
      onFocusIn={() => s.setActive(t.id)}
    >
      {quote && <blockquote class="awiki-quote">{quote}</blockquote>}
      {orphaned && other && (
        <a class="awiki-c-muted" href={`/p/${input.page.id}@${t.anchor_version?.number}`}>
          Made on v{t.anchor_version?.number} — view it there
        </a>
      )}
      <CommentItem c={t} s={s} input={input} canModerate={viewer.can_manage} />
      {t.replies.map((r) => (
        <CommentItem key={r.id} c={r} s={s} input={input} canModerate={viewer.can_manage} />
      ))}
      {t.resolved && (
        <p class="awiki-c-muted awiki-resolved-note">
          Resolved by {t.resolved.by.display_name}
          {t.resolved.note ? `: ${t.resolved.note}` : ""}
        </p>
      )}
      {error && <p class="awiki-c-error">{error}</p>}
      {active && replying && (
        <Composer
          placeholder="Reply"
          label="Reply"
          autoFocus
          cancel={() => setReplying(false)}
          submit={async (body) => {
            const err = await s.actions.reply(t.id, body);
            if (!err) setReplying(false);
            return err;
          }}
        />
      )}
      {active && !replying && (
        <div class="awiki-thread-actions">
          {viewer.can_comment && (
            <button type="button" class="awiki-c-btn" onClick={() => setReplying(true)}>
              Reply
            </button>
          )}
          {canState && (
            <button
              type="button"
              class="awiki-c-btn"
              onClick={async (e) => {
                e.stopPropagation();
                setError(
                  t.state === "open" ? await s.actions.resolve(t.id) : await s.actions.reopen(t.id),
                );
              }}
            >
              {t.state === "open" ? "Resolve" : "Reopen"}
            </button>
          )}
        </div>
      )}
    </article>
  );
}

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
        <button
          type="button"
          class="awiki-icon-btn"
          aria-label="Close comments"
          onClick={() => s.setOpen(false)}
        >
          ✕
        </button>
      </div>
      <div class="awiki-comments-body">
        {s.draft && (
          <div class="awiki-thread active awiki-draft">
            {s.draft.anchor && (
              <blockquote class="awiki-quote">{s.draft.anchor.quote.exact}</blockquote>
            )}
            <Composer
              placeholder={
                s.draft.anchor ? "Comment on the selected text" : "Comment on the whole page"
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
          <p class="awiki-c-hint">Select text in the page to comment on it.</p>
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
}: {
  s: CommentsState;
  frame: HTMLIFrameElement | null;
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
      onClick={() => s.startDraft(sel.anchor)}
    >
      Comment
    </button>
  );
}
