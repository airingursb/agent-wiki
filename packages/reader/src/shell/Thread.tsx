import { REACTION_EMOJI, REACTIONS, type ReactionName } from "@awiki/core/anchors";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import type { Comment, Thread } from "./comments-api.js";
import { canHandOffAgain, HandoffRow } from "./Handoff.js";
import type { CommentsState } from "./useComments.js";

/**
 * One thread in the comments panel, and the composer (§11.1, D32). Bodies,
 * quotes and names are written by other people and are rendered as text,
 * never as HTML. Buttons follow `input.viewer`; the server re-checks writes.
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
      {!input.local && <Reactions c={c} s={s} can={input.viewer.can_comment} />}
    </div>
  );
}

export function ThreadCard({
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
      {orphaned && other && !input.local && (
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
      {t.handoff && <HandoffRow h={t.handoff} />}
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
          {!input.local && viewer.can_edit && t.state === "open" && canHandOffAgain(t.handoff) && (
            <button
              type="button"
              class="awiki-c-btn"
              title="Ask the agent that wrote this page to act on this thread"
              onClick={async (e) => {
                e.stopPropagation();
                setError(await s.actions.handOff(t.id));
              }}
            >
              Hand to author's agent
            </button>
          )}
        </div>
      )}
    </article>
  );
}
