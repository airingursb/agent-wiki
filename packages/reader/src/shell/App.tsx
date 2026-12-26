import type { Anchor } from "@awiki/core/anchors";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Bell } from "../bell/Bell.js";
import { activeHeading, showToc, tocItems } from "../display.js";
import type { ShellInput } from "../input.js";
import { acceptMessage, type Heading, type ShellMessage, shellMessage } from "../protocol.js";
import { AppState, type Broken } from "./AppState.js";
import { liveView } from "./api.js";
import { CommentsPanel, SelectionButton } from "./Comments.js";
import { DeckBar, Overview, PhoneNotes, SlideComment } from "./Deck.js";
import { Links } from "./Links.js";
import { More } from "./More.js";
import { PickHint } from "./Pick.js";
import { Share } from "./Share.js";
import { SANDBOX } from "./sandbox.js";
import { Toc } from "./Toc.js";
import { useComments } from "./useComments.js";
import { useDeck } from "./useDeck.js";
import { useLive } from "./useLive.js";

/** What the live-update notice says (§8.8). */
type Notice =
  | { kind: "available"; number: number }
  | { kind: "loading"; number: number }
  | { kind: "updated"; number: number }
  | { kind: "deleted" }
  | { kind: "stopped" };

/** `/p/pg_…@3`: the reader shows a pinned version, so a new one is offered, not swapped in. */
function pinnedVersion(): boolean {
  try {
    return typeof location !== "undefined" && decodeURIComponent(location.pathname).includes("@");
  } catch {
    return false;
  }
}

export { SANDBOX };

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * The reader shell. Every string from `input` and from the bridge is written
 * by someone else and is rendered as text (JSX children), never as HTML.
 * Messages from the page only move the UI; nothing here writes to the server
 * because of one (D11).
 */
export function App({ input }: { input: ShellInput }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [scrollY, setScrollY] = useState(0);
  const [tocPinned, setTocPinned] = useState(false);
  // The page's origin is opaque (no allow-same-origin), so "*" is the only
  // target origin that reaches it. Messages carry only ids, anchors or requests.
  const send = useCallback(
    (msg: ShellMessage) => frame.current?.contentWindow?.postMessage(shellMessage(msg), "*"),
    [],
  );
  // The version on screen: the one the server rendered, until a newer one is swapped in (§8.8).
  const [view, setView] = useState({
    url: input.content_url,
    version: input.version,
    title: input.page.title,
  });
  const shown = useMemo<ShellInput>(
    () => ({
      ...input,
      content_url: view.url,
      version: view.version,
      page: { ...input.page, title: view.title },
    }),
    [input, view],
  );
  const comments = useComments(shown, send);
  const onComment = useRef(comments.onBridge);
  onComment.current = comments.onBridge;
  const deck = useDeck(shown, send);
  const onDeck = useRef(deck.onBridge);
  onDeck.current = deck.onBridge;
  /** Selected on a slide while presenting: the comment is about it. */
  const [about, setAbout] = useState<Anchor | null>(null);
  const onStage = useRef(false);
  onStage.current = deck.presenting;
  /** Web apps: whether they got to show something (§14.4). */
  const [appShown, setAppShown] = useState(false);
  const [broken, setBroken] = useState<Broken | null>(null);
  const headingsRef = useRef<Heading[]>([]);
  const scrollRef = useRef(0);
  /** After a swap, the heading to scroll back to once the new version reports its headings. */
  const restoreTo = useRef<string | null>(null);

  // Layout effect: listen before the browser paints and the frame can load.
  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = acceptMessage(event, frame.current?.contentWindow ?? null);
      if (!msg) return;
      if (msg.type === "headings") {
        headingsRef.current = msg.items;
        setHeadings(msg.items);
        const id = restoreTo.current;
        if (id && msg.items.some((h) => h.id === id)) {
          restoreTo.current = null;
          send({ type: "scroll-to", id });
        }
      } else if (msg.type === "scroll") {
        scrollRef.current = msg.y;
        setScrollY(msg.y);
      } else if (msg.type === "shown") setAppShown(true);
      else if (msg.type === "broken") setBroken({ what: msg.what, text: msg.text });
      onDeck.current(msg);
      onComment.current(msg);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [send]);

  const [notice, setNotice] = useState<Notice | null>(null);
  const onNumber = useRef(view.version.number);
  onNumber.current = view.version.number;
  const pinned = useMemo(pinnedVersion, []);
  useLive(input.page.id, {
    published: async (v) => {
      if (v.number <= onNumber.current) return;
      // Not in the middle of a show either.
      if (pinned || onStage.current) {
        setNotice({ kind: "available", number: v.number });
        return;
      }
      setNotice({ kind: "loading", number: v.number });
      try {
        const next = await liveView(input.page.id);
        if (next.version.number <= onNumber.current) return;
        restoreTo.current = activeHeading(headingsRef.current, scrollRef.current);
        const { title, ...version } = next.version;
        setAppShown(false);
        setBroken(null);
        setView((v) => ({
          url: next.url,
          version: { ...version, kind: v.version.kind ?? "html" },
          title,
        }));
        setNotice({ kind: "updated", number: version.number });
      } catch {
        setNotice({ kind: "available", number: v.number });
      }
    },
    threads: () => void comments.refresh(),
    closed: (reason) => setNotice({ kind: reason === "gone" ? "deleted" : "stopped" }),
  });
  useEffect(() => {
    if (notice?.kind !== "updated") return;
    const t = setTimeout(() => setNotice(null), 6_000);
    return () => clearTimeout(t);
  }, [notice]);

  const { page, version, display } = shown;
  const items = useMemo(() => tocItems(headings), [headings]);
  const active = activeHeading(headings, scrollY);
  const tocVisible = showToc(display, items.length);

  const openCount = (comments.threads ?? []).filter(
    (t) => t.state === "open" && (!t.deleted || t.replies.some((r) => !r.deleted)),
  ).length;
  const commentsButton = comments.enabled && (
    <button
      type="button"
      class={`awiki-comments-toggle${display.header === "none" ? " floating" : ""}`}
      aria-pressed={comments.open}
      title="Comments"
      onClick={() => comments.setOpen(!comments.open)}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M4 5h16v11H9l-5 4z" />
      </svg>
      <span>{openCount > 0 ? openCount : ""}</span>
      <span class="awiki-sr">Comments</span>
    </button>
  );
  const isDeck = deck.slides.length > 0;
  const { commenting, setCommenting } = deck;
  useEffect(() => {
    if (!commenting) setAbout(null);
  }, [commenting]);
  const scrollTo = (id: string) => send({ type: "scroll-to", id });
  const scrollBy = (dy: number) => send({ type: "scroll-by", dy });
  const onPinnedChange = useCallback((p: boolean) => setTocPinned(p), []);

  return (
    <div
      class={`awiki-shell header-${display.header}${tocVisible ? ` with-toc${tocPinned ? " toc-pinned" : ""}` : ""}${comments.enabled && comments.open ? " with-comments" : ""}${deck.presenting ? " presenting" : ""}${deck.presenting && deck.notes ? " with-notes" : ""}`}
    >
      {display.header !== "none" && (
        <header class="awiki-topbar">
          <a
            class="awiki-home-link"
            href="/"
            title={input.local ? "Reload the draft" : "All pages"}
          >
            <span class="awiki-sr">{input.local ? "Reload the draft" : "All pages"}</span>
            <svg
              width="18"
              height="18"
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
          </a>
          <h1 class="awiki-title" title={page.address ?? undefined}>
            {page.title}
          </h1>
          <span class="awiki-version">v{version.number}</span>
          {display.meta === "on" && (
            <span class="awiki-meta">
              <span class="awiki-author" title={`@${version.author.handle}`}>
                {version.author.display_name}
              </span>
              {" · "}
              <time dateTime={new Date(version.created_at).toISOString()}>
                {formatDate(version.created_at)}
              </time>
            </span>
          )}
          {page.links && <Links links={page.links} />}
          {input.local ? (
            <span
              class="awiki-share awiki-local"
              title="Only on this computer; nothing is published"
            >
              Local review
            </span>
          ) : (
            <Share pageId={page.id} visibility={page.visibility} share={input.share} />
          )}
          {commentsButton}
          {!input.local && <More input={shown} send={send} />}
          {input.viewer.me && !input.local && <Bell />}
        </header>
      )}
      {display.header === "none" && !comments.open && commentsButton}
      {tocVisible && (
        <Toc
          items={items}
          active={active}
          go={scrollTo}
          scrollBy={scrollBy}
          onPinnedChange={onPinnedChange}
        />
      )}
      <main class="awiki-frame">
        <iframe
          ref={frame}
          title={page.title}
          src={view.url}
          sandbox={SANDBOX}
          referrerpolicy="no-referrer"
          // Ask again once loaded, in case the first report raced our listener.
          onLoad={() => {
            send({ type: "report" });
            comments.pushHighlights();
          }}
        />
      </main>
      {shown.version.kind === "app" && (
        <AppState key={view.url} input={shown} shown={appShown} broken={broken} />
      )}
      {isDeck && <DeckBar deck={deck} s={comments} input={shown} />}
      {deck.presenting && deck.notes && <PhoneNotes deck={deck} />}
      {deck.overview && <Overview deck={deck} s={comments} input={shown} />}
      {deck.presenting && deck.commenting && (
        <SlideComment deck={deck} s={comments} about={about} />
      )}
      <PickHint s={comments} />
      {notice && (
        <LiveNotice
          notice={notice}
          href={input.local ? "/" : `/p/${encodeURIComponent(page.id)}`}
          local={Boolean(input.local)}
          dismiss={() => setNotice(null)}
        />
      )}
      {comments.enabled && comments.open && <CommentsPanel s={comments} input={shown} />}
      {comments.enabled && input.viewer.can_comment && (
        <SelectionButton
          s={comments}
          frame={frame.current}
          pick={(anchor) => {
            if (!deck.presenting) return comments.startDraft(anchor);
            setAbout(anchor);
            setCommenting(true);
          }}
        />
      )}
    </div>
  );
}

function LiveNotice({
  notice,
  href,
  local,
  dismiss,
}: {
  notice: Notice;
  href: string;
  local: boolean;
  dismiss: () => void;
}) {
  const text =
    notice.kind === "loading"
      ? `v${notice.number} is available. Loading it…`
      : notice.kind === "updated"
        ? `Now showing v${notice.number}.`
        : notice.kind === "available"
          ? `v${notice.number} is available.`
          : notice.kind === "deleted"
            ? "This page was deleted."
            : local
              ? "This review has ended. You can close the tab."
              : "Live updates stopped. Reload to see changes.";
  return (
    <div class={`awiki-live ${notice.kind}`} role="status">
      <span>{text}</span>
      {notice.kind === "available" && <a href={href}>Open it</a>}
      {notice.kind !== "loading" && (
        <button type="button" class="awiki-live-close" onClick={dismiss} title="Dismiss">
          <span aria-hidden="true">×</span>
          <span class="awiki-sr">Dismiss</span>
        </button>
      )}
    </div>
  );
}
