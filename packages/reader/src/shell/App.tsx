import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { activeHeading, showToc, tocItems } from "../display.js";
import type { ShellInput } from "../input.js";
import { acceptMessage, type Heading, type ShellMessage, shellMessage } from "../protocol.js";
import { CommentsPanel, SelectionButton } from "./Comments.js";
import { Share } from "./Share.js";
import { Toc } from "./Toc.js";
import { useComments } from "./useComments.js";

/**
 * The iframe sandbox (design §8.3). Never add `allow-same-origin`: without it
 * the page runs with an opaque origin and can't read any storage or cookies,
 * even if the content origin were misconfigured.
 */
export const SANDBOX =
  "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";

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
  const comments = useComments(input, send);
  const onComment = useRef(comments.onBridge);
  onComment.current = comments.onBridge;

  // Layout effect: listen before the browser paints and the frame can load.
  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = acceptMessage(event, frame.current?.contentWindow ?? null);
      if (!msg) return;
      if (msg.type === "headings") setHeadings(msg.items);
      else if (msg.type === "scroll") setScrollY(msg.y);
      onComment.current(msg);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const { page, version, display } = input;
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
  const scrollTo = (id: string) => send({ type: "scroll-to", id });
  const scrollBy = (dy: number) => send({ type: "scroll-by", dy });
  const onPinnedChange = useCallback((p: boolean) => setTocPinned(p), []);

  return (
    <div
      class={`awiki-shell header-${display.header}${tocVisible ? ` with-toc${tocPinned ? " toc-pinned" : ""}` : ""}${comments.enabled && comments.open ? " with-comments" : ""}`}
    >
      {display.header !== "none" && (
        <header class="awiki-topbar">
          <a class="awiki-home-link" href="/" title="All pages">
            <span class="awiki-sr">All pages</span>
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
          <Share pageId={page.id} visibility={page.visibility} share={input.share} />
          {commentsButton}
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
          src={input.content_url}
          sandbox={SANDBOX}
          referrerpolicy="no-referrer"
          // Ask again once loaded, in case the first report raced our listener.
          onLoad={() => {
            send({ type: "report" });
            comments.pushHighlights();
          }}
        />
      </main>
      {comments.enabled && comments.open && <CommentsPanel s={comments} input={input} />}
      {comments.enabled && input.viewer.can_comment && (
        <SelectionButton s={comments} frame={frame.current} />
      )}
    </div>
  );
}
